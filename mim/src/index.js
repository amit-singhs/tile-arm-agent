/**
 * mimOE entry point of the arm-agent mim.
 *
 * Invoked once per HTTP request with the mimOE context ({ env, info, storage,
 * http }). The same file runs under dev-server/ against a compatible context,
 * so what you test locally is what gets deployed.
 */
import { handle } from './app.js';

/* global mimikModule */
mimikModule.exports = function (context, req, res) {
  handle(context, req, res);
};
