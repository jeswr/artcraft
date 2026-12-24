// AUTHORED-BY Claude Opus 5.6
// Loaded into the Solid server with --require. It reads its own profile and ArtCraft's client
// document by their public names, so connections to the suite's *.example hosts go to the suite.
const net = require("node:net");

const port = Number(process.env.E2E_FRONT_PORT);
const connect = net.Socket.prototype.connect;

net.Socket.prototype.connect = function (...args) {
  // Node passes either its own normalised [options, callback] array, or the caller's arguments.
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (options && typeof options === "object" && typeof options.host === "string" && options.host.endsWith(".example")) {
    options.host = "127.0.0.1";
    options.port = port;
  }
  return connect.apply(this, args);
};
