const { loginHandler } = require('./login-guard');

// Login for the lodging pages. The admin login works here too.
const lodging = loginHandler({ accommodation: 'accommodation', admin: 'accommodation' }, 24);
// The lodging desk (/ac) takes all three logins in one call, so a wrong password counts once.
const desk = loginHandler({ accommodation: 'accommodation', admin: 'admin', checkin: 'checkin' }, 24);
exports.handler = event => (/"desk":true/.test(event.body || '') ? desk : lodging)(event);
