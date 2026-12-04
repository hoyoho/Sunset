'use strict';

function pad(n) {
  return String(n).padStart(2, '0');
}

/** 本地时间戳：YYYY-MM-DD HH:mm:ss */
function stamp(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

module.exports = { stamp };
