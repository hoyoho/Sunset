function pad(value) {
  return String(value).padStart(2, '0');
}

// 本地时间 YYYY-MM-DD HH:mm:ss，用于所有程序自动生成的时间戳
function stamp(date = new Date()) {
  return [
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`,
  ].join(' ');
}

module.exports = { stamp };
