'use strict';

const SECRET_PARAM = /([?&](?:[\w-]*(?:token|secret|password|key|signature|jwt)|code|state)=)[^&#\s]*/gi;

/** An address with the value of every secret query parameter removed, for the log. */
module.exports = function redactUrl(url) {
  return url ? String(url).replace(SECRET_PARAM, '$1[hidden]') : url;
};
