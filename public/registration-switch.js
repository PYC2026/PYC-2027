/* ============================================================================
   PYC REGISTRATION SWITCH. Edit THIS file to open registration.

   open: false  -> prices show as TBA, the registration pages show "Registration
                   opens soon", and the server refuses new registrations.
   open: true   -> the price numbers show again and people can register.
   Before opening, set the prices, dates and payment accounts in
   netlify/functions/registration-settings.js.

   lodgingOpen works the same way for the accommodation and tenting pages. Those
   still hold 2026 rooms, prices and closing dates, so update them before opening.

   volunteerOpen works the same way for the volunteer form. Its table
   (add-volunteer-applications-table.sql) must exist before it can save.

   The pages and the server functions both read this one file.
   ========================================================================== */
var PYC_REGISTRATION = {
    open: false,
    lodgingOpen: false,
    volunteerOpen: false
};

/* ---- No need to edit below this line ---- */
if (typeof module !== 'undefined' && module.exports) {
    module.exports = PYC_REGISTRATION;
} else {
    // A page marked <html data-hold="registration">, "lodging" or "volunteer" shows a notice while its switch is off.
    (function () {
        var root = document.documentElement;
        var kind = root.getAttribute('data-hold');
        if (!kind) return;
        var NOTICES = {
            registration: { open: PYC_REGISTRATION.open, title: 'Registration opens soon',
                text: 'Join us June 2&ndash;6, 2027 in Davao, Mindanao. The exact venue and prices will be announced soon.',
                follow: 'Follow us on Facebook and Instagram for updates.' },
            lodging: { open: PYC_REGISTRATION.lodgingOpen, title: 'Lodging details coming soon',
                text: 'PYC 2027 will be held in Davao, Mindanao. We will share lodging options and prices once the exact venue is announced.',
                follow: 'Follow us on Facebook and Instagram for updates.' },
            volunteer: { open: PYC_REGISTRATION.volunteerOpen, title: 'Volunteering is not open yet',
                text: 'Thank you for your heart to serve at PYC 2027.',
                follow: 'Please follow us on Facebook and Instagram, where we will announce when volunteer sign-ups open.' }
        };
        var notice = NOTICES[kind] || NOTICES.registration;
        if (notice.open) return;

        root.className += ' pyc-held';
        var css = document.createElement('style');
        css.textContent =
            'html.pyc-held body > *:not(#pycHold) { display: none !important; }' +
            'html.pyc-held, html.pyc-held body { background: #4c4555 !important; padding: 0 !important; margin: 0 !important; max-width: none !important; }' +
            '#pycHold { min-height: 100vh; min-height: 100svh; box-sizing: border-box; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 48px 24px; text-align: center; color: #f2f0f3; overflow: hidden; background: url(/img/theme/leaves-left.webp) left min(0px, calc(50vw - 720px)) top 0 / auto 100% no-repeat, url(/img/theme/leaves-right.webp) right min(0px, calc(50vw - 720px)) top 0 / auto 100% no-repeat, #4c4555; font-family: Inter, -apple-system, "Segoe UI", Arial, sans-serif; }' +
            '#pycHold .hold-theme { width: min(78vw, 400px); height: auto; margin-bottom: 34px; }' +
            '#pycHold .hold-logo { width: 120px; height: auto; margin-top: 46px; }' +
            '#pycHold h1 { margin: 0; font-size: clamp(2.5rem, 9vw, 4rem); line-height: 1; color: #f2f0f3; text-wrap: balance; }' +
            '#pycHold p { margin: 18px 0 0; max-width: 34em; font-size: 1.1rem; line-height: 1.55; color: #dcd8e0; }' +
            '#pycHold .hold-links { margin-top: 34px; display: flex; flex-wrap: wrap; gap: 14px; justify-content: center; }' +
            '#pycHold a { display: inline-block; padding: 13px 26px; border-radius: 999px; font-weight: 600; text-decoration: none; background: #f3a830; color: #000; }' +
            '#pycHold .hold-break { flex-basis: 100%; height: 0; }' +
            '#pycHold a.quiet { background: transparent; color: #f2f0f3; box-shadow: inset 0 0 0 1px rgba(255,255,255,0.35); }';
        document.head.appendChild(css);

        function show() {
            if (document.getElementById('pycHold')) return;
            var box = document.createElement('div');
            box.id = 'pycHold';
            box.innerHTML =
                '<img class="hold-theme" src="/img/theme/abide.webp" width="1000" height="427" alt="PYC 2027: Abide">' +
                '<h1>' + notice.title + '</h1>' +
                '<p>' + notice.text + '</p>' +
                '<p>' + notice.follow + '</p>' +
                '<div class="hold-links"><a href="/">Back to the home page</a><span class="hold-break"></span>' +
                '<a class="quiet" href="https://www.facebook.com/share/1D9PJw6wkq/?mibextid=wwXIfr" target="_blank" rel="noopener">Facebook</a>' +
                '<a class="quiet" href="https://www.instagram.com/philippineyouthforchrist?igsh=c2Q0MjAwbWh1cXZ2" target="_blank" rel="noopener">Instagram</a></div>' +
                '<img class="hold-logo" src="/img/pyc-logo.png" alt="Philippine Youth for Christ logo">';
            document.body.appendChild(box);
        }
        // register-v2.html and volunteer.html call release() after the server confirms a staff tester. It only
        // changes what this browser shows: the server checks the login on every submission.
        var released = false;
        window.PYC_HOLD = { release: function () {
            released = true;
            root.classList.remove('pyc-held');
            var box = document.getElementById('pycHold');
            if (box) box.parentNode.removeChild(box);
        } };
        function start() { if (!released) show(); }
        if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
    })();
}
