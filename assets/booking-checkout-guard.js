/*
  Re-checks booked times just before checkout.

  The appointment picker (assets/appointment-picker.js) checks the calendar
  when the product page loads, but a time can sit in a cart for days. If
  someone else pays for that time in the meantime, or staff move another
  booking onto it, the old cart would still check out and double-book.

  So when a cart holding an appointment heads to checkout, this asks the
  booking Apps Script for the calendar's busy times again. A time that is now
  taken (or already past) is removed from the cart, and the customer is sent
  back to the product page to pick another; the picker reads the
  `appointment_taken` parameter and explains why.

  Fails open: if the cart or the script can't be reached in time, checkout
  goes ahead, and the Apps Script still flags any clash when the order is paid.

  Covers every theme checkout button (cart page, cart notification, drawer).
  It can't cover checkout links that skip the theme, such as abandoned-checkout
  emails; the cart page hides express checkout buttons for appointment carts.

  Loaded from layout/theme.liquid with data-booking-url set to
  settings.booking_script_url.
*/
(() => {
  if (window.bookingCheckoutGuard) return;
  window.bookingCheckoutGuard = true;

  const scriptUrl = document.currentScript && document.currentScript.dataset.bookingUrl;
  if (!scriptUrl) return;

  const TIMEOUT_MS = 15000;
  const HOUR = 3600000;
  const root = () => (window.Shopify && window.Shopify.routes && window.Shopify.routes.root) || '/';

  let verified = false;
  let checking = false;

  const withTimeout = async (url, options = {}) => {
    const controller = 'AbortController' in window ? new AbortController() : null;
    const timer = controller && setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await fetch(url, { ...options, signal: controller ? controller.signal : undefined });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const appointmentItems = (cart) =>
    cart.items
      .filter((item) => item.properties && item.properties._appointment_start && item.properties._calendar_id)
      .map((item) => ({
        item,
        start: Date.parse(item.properties._appointment_start),
        end: Date.parse(item.properties._appointment_end || item.properties._appointment_start),
        calendar: item.properties._calendar_id,
        label: item.properties.Appointment || '',
      }))
      .filter((booking) => !Number.isNaN(booking.start));

  // Busy times for one calendar over the span these bookings cover. Whole
  // hours, so checkouts around the same time share the script's short cache.
  const busyFor = async (calendar, bookings) => {
    const start = Math.floor(Math.min(...bookings.map((b) => b.start)) / HOUR) * HOUR;
    const end = Math.ceil(Math.max(...bookings.map((b) => Math.max(b.end, b.start + 1))) / HOUR) * HOUR;
    const url = new URL(scriptUrl);
    url.searchParams.set('calendar', calendar);
    url.searchParams.set('start', new Date(start).toISOString());
    url.searchParams.set('end', new Date(end).toISOString());
    // Plain GET, no custom headers: no CORS preflight (see appointment-picker.js).
    const data = await withTimeout(url.toString(), { credentials: 'omit' });
    if (!data || data.ok !== true || !Array.isArray(data.busy)) throw new Error((data && data.error) || 'bad response');
    return data.busy;
  };

  // Returns the first booking that can no longer be had, with the reason, or
  // null when every booked time is still free.
  const findTaken = async () => {
    const cart = await withTimeout(`${root()}cart.js`, { headers: { Accept: 'application/json' } });
    const bookings = appointmentItems(cart);
    if (!bookings.length) return null;

    const now = Date.now();
    const past = bookings.find((b) => b.start <= now);
    if (past) return { booking: past, reason: 'past' };

    const calendars = [...new Set(bookings.map((b) => b.calendar))];
    for (const calendar of calendars) {
      const mine = bookings.filter((b) => b.calendar === calendar);
      const busy = await busyFor(calendar, mine);
      const taken = mine.find((b) => busy.some(([start, end]) => start < b.end && end > b.start));
      if (taken) return { booking: taken, reason: 'taken' };
    }
    return null;
  };

  const removeFromCart = async (item) => {
    await withTimeout(`${root()}cart/change.js`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ id: item.key, quantity: 0 }),
    });
  };

  const sendBackToPicker = async ({ booking, reason }) => {
    let removed = false;
    try {
      await removeFromCart(booking.item);
      removed = true;
    } catch (error) {
      console.warn('Booking checkout guard: could not remove the line', error);
    }
    const url = new URL(booking.item.url || `${root()}cart`, window.location.origin);
    url.searchParams.set('appointment_taken', booking.label || 'That time');
    url.searchParams.set('appointment_reason', reason);
    if (removed) url.searchParams.set('appointment_removed', '1');
    window.location.assign(url.toString());
  };

  const setBusy = (button, busy) => {
    if (!button) return;
    button.toggleAttribute('aria-busy', busy);
    button.classList.toggle('booking-guard--checking', busy);
    if (busy) {
      button.dataset.bookingGuardWasDisabled = button.disabled ? '1' : '';
      button.disabled = true;
    } else {
      button.disabled = button.dataset.bookingGuardWasDisabled === '1';
    }
  };

  // Runs the check, then either continues to checkout or sends the customer
  // back to pick another time.
  const guard = async (button, proceed) => {
    if (checking) return;
    checking = true;
    setBusy(button, true);
    let result = null;
    try {
      result = await findTaken();
    } catch (error) {
      // Fail open: the paid-order script still flags a clash.
      console.warn('Booking checkout guard: could not re-check availability', error);
    }
    if (result) {
      await sendBackToPicker(result);
      return;
    }
    checking = false;
    setBusy(button, false);
    // requestSubmit fires the submit event synchronously, so the pass only
    // covers this one resubmission; a later checkout is checked again.
    verified = true;
    try {
      proceed();
    } finally {
      verified = false;
    }
  };

  const isCheckoutSubmit = (form, submitter) => {
    if (submitter && submitter.name === 'checkout') return true;
    const action = (submitter && submitter.getAttribute('formaction')) || form.getAttribute('action') || '';
    return /\/checkout(\b|$)/.test(action);
  };

  document.addEventListener(
    'submit',
    (event) => {
      if (verified) return;
      const form = event.target;
      const submitter = event.submitter || null;
      if (!(form instanceof HTMLFormElement) || !isCheckoutSubmit(form, submitter)) return;

      event.preventDefault();
      event.stopImmediatePropagation();
      guard(submitter, () => {
        if (form.requestSubmit) {
          form.requestSubmit(submitter && submitter.form === form ? submitter : undefined);
        } else {
          // Old browsers: a hidden field keeps the checkout intent.
          if (submitter && submitter.name) {
            const hidden = document.createElement('input');
            hidden.type = 'hidden';
            hidden.name = submitter.name;
            hidden.value = submitter.value || '';
            form.appendChild(hidden);
          }
          form.submit();
        }
      });
    },
    true
  );

  document.addEventListener(
    'click',
    (event) => {
      if (verified || event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target.closest && event.target.closest('a[href]');
      if (!link) return;
      const url = new URL(link.href, window.location.href);
      if (url.origin !== window.location.origin || !/^\/checkout(\/|$)/.test(url.pathname)) return;

      event.preventDefault();
      event.stopImmediatePropagation();
      guard(null, () => window.location.assign(url.toString()));
    },
    true
  );

  // Coming back with the browser's Back button restores this page from cache;
  // check again next time.
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) checking = false;
  });
})();
