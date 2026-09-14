// Hand-written declaration for the vendored oauth.mjs (kept as JS on purpose
// — see the header in that file).
import type { Router, RequestHandler } from "express";

export function createOAuth(opts: {
  baseUrl: string;
  authPassword: string;
  serviceName: string;
}): { router: Router; requireAuth: RequestHandler };
