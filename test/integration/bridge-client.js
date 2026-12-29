"use strict";

const http = require("node:http");
const { buffer } = require("node:stream/consumers");

// Model the Node stdio client. The bridge deliberately rejects requests from
// browser origins, including the editor document. Only contact test listeners.
module.exports = async function requestLoopback(url, { method, headers, body, signal } = {}) {
  const target = new URL(url);
  if (
    target.protocol !== "http:" ||
    target.hostname !== "127.0.0.1" ||
    !target.port ||
    target.username ||
    target.password
  ) {
    throw new Error("Expected an ephemeral loopback listener.");
  }
  const response = await new Promise((resolve, reject) => {
    const request = http.request(target, { method, headers, signal, agent: false }, resolve);
    request.on("error", reject);
    request.end(body);
  });
  const bytes = await buffer(response);
  return new Response(bytes.length ? bytes : null, {
    status: response.statusCode,
    headers: response.headers,
  });
};
