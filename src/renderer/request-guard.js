(() => {
  'use strict';

  function create() {
    let seq = 0;
    return {
      next() {
        const token = ++seq;
        return () => token === seq;
      },
      token() {
        const token = seq;
        return () => token === seq;
      },
      invalidate() {
        seq += 1;
      },
      current() {
        return seq;
      },
    };
  }

  window.SunsetRequestGuard = { create };
})();
