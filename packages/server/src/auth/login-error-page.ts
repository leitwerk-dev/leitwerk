import type { FastifyReply, FastifyRequest } from "fastify";
import type { LoginError } from "./login-error.js";

const messages = {
	denied: {
		title: "Access denied",
		body: "This account doesn’t have access to Leitwerk. Try a different account or ask your project administrator for access.",
	},
	expired: {
		title: "Start a new sign-in",
		body: "This sign-in link has expired or belongs to another browser. Sign in again in this window and make sure cookies are enabled.",
	},
	cancelled: {
		title: "Sign-in cancelled",
		body: "You stopped before completing sign-in. You can try again whenever you’re ready.",
	},
	unavailable: {
		title: "Sign-in is unavailable",
		body: "We couldn’t verify your account right now. Wait a moment and try again. If this keeps happening, contact your administrator.",
	},
	failed: {
		title: "Sign-in didn’t finish",
		body: "We couldn’t complete your sign-in. Try again or contact your administrator if the problem continues.",
	},
};

// The callback is a top-level navigation, before the SPA has a session.
// Keep this document self-contained and render only fixed, local copy.
export function sendLoginError(
	request: FastifyRequest,
	reply: FastifyReply,
	status: number,
	error: string,
	reason: LoginError["reason"] | "failed",
) {
	reply
		.code(status)
		.header("Cache-Control", "no-store")
		.header("Vary", "Accept")
		.header("Referrer-Policy", "no-referrer");
	const html = request.headers.accept?.split(",").some((range) => {
		const [type, ...params] = range.trim().toLowerCase().split(";");
		return (
			type.trim() === "text/html" && !params.some((p) => /^q\s*=\s*0(?:\.0*)?$/.test(p.trim()))
		);
	});
	if (!html) return reply.send({ error });
	const { title, body } = messages[reason];
	return reply
		.type("text/html; charset=utf-8")
		.header(
			"Content-Security-Policy",
			"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
		)
		.send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Leitwerk</title>
<style>
:root { color-scheme: light dark; --bg: #f7f8fa; --panel: white; --ink: #18212b; --muted: #4c5968; --line: #d9dee5; --accent: #2f61b7; --soft: #edf3fd }
@media (prefers-color-scheme: dark) {
  :root { --bg: #11161e; --panel: #1b222d; --ink: #f2f5fa; --muted: #b6c1d0; --line: #374251; --accent: #9dc2ff; --soft: #223555 }
}
* { box-sizing: border-box }
body { margin: 0; min-height: 100vh; min-height: 100svh; padding: 1rem; display: grid; place-items: center; color: var(--ink); background: var(--bg); font: 1rem/1.55 system-ui, sans-serif }
main { width: min(100%, 29rem); padding: clamp(1.5rem, 6vw, 2.5rem); background: var(--panel); border: 1px solid var(--line); border-radius: 1rem; box-shadow: 0 8px 26px #1624430a }
header, nav { display: flex; align-items: center; gap: .75rem; flex-wrap: wrap }
header { font-size: 1.125rem; font-weight: 650; letter-spacing: -.025em }
svg { color: var(--accent); background: var(--soft); border-radius: .6rem; padding: .5rem; width: 2.5rem; height: 2.5rem }
h1 { font-size: clamp(1.5rem, 5vw, 1.875rem); line-height: 1.15; letter-spacing: -.035em; margin: 1.75rem 0 .75rem }
p { color: var(--muted); margin: 0 0 1.75rem }
a { color: var(--accent); padding: .65rem .75rem; font-size: .9375rem; font-weight: 600; text-decoration: none; border-radius: .5rem }
a:first-child { padding-inline: 1.15rem; background: var(--accent); color: var(--panel) }
a:hover { text-decoration: underline; text-underline-offset: .2em }
a:focus-visible { outline: 3px solid var(--accent); outline-offset: 3px }
</style>
</head>
<body>
<main>
<header><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><rect x="4" y="10" width="16" height="12" rx="3"/><path d="M7 10V7a5 5 0 0 1 10 0v3M12 15v2"/></svg>Leitwerk</header>
<h1>${title}</h1>
<p>${body}</p>
<nav aria-label="Sign-in options"><a href="/auth/login">Try again</a><a href="/">Back to home</a></nav>
</main>
</body>
</html>`);
}
