import adapter from '@sveltejs/adapter-static';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import type { Config } from '@sveltejs/kit';
import { emulatorPorts } from './src/lib/firebase/emulatorPorts.ts';

const verificationVersion = process.env.BOOK_TRACKER_BUILD_VERSION;

// Emulator suites (VITE_EMULATOR=1, set by playwright.config.ts and the
// README's emulator dev loop) talk to local Auth/Firestore/Functions
// emulators on their own ports (firebase.json's, or the free ones
// emulator-exec.ts chose) — different origins, so connect-src must name
// them there. Production builds never set the variable, so the shipped
// policy contains no loopback origin.
const ports = emulatorPorts(process.env);
const emulatorConnectSrc: (`http://127.0.0.1:${number}` | `ws://127.0.0.1:${number}`)[] =
	process.env.VITE_EMULATOR
		? [
				`http://127.0.0.1:${ports.auth}`,
				`http://127.0.0.1:${ports.firestore}`,
				`http://127.0.0.1:${ports.functions}`,
				`ws://127.0.0.1:${ports.firestore}`
			]
		: [];

const config: Config = {
	// Consult https://svelte.dev/docs/kit/integrations
	// for more information about preprocessors
	preprocess: vitePreprocess(),

	kit: {
		// Normal deploy builds keep SvelteKit's rotating version. The artifact
		// test pins this to the committed version so it can prove a clean
		// rebuild is byte-for-byte current despite SvelteKit's random default.
		...(verificationVersion === undefined
			? {}
			: { version: { name: verificationVersion } }),
		// adapter-static: the build in public/ is uploaded to Cloudflare Pages
		// by cloudflare/assemble.ts (which adds the worker) and its index.html
		// is synchronized into the profile renderer's shell.
		adapter: adapter({
			// Output directory (tracked artifacts: index.html, service-worker.js,
			// _app/version.json; the immutable chunks are gitignored)
			pages: 'public',
			assets: 'public',
			fallback: 'index.html',
			precompress: false,
			strict: true
		}),
		prerender: {
			handleHttpError: 'warn'
		},
		// Register the service worker only inside AppShell (signed-in app routes)
		// so anonymous /profiles/<username> visitors never install or download
		// the private app's precache.
		serviceWorker: {
			register: false
		},
		// SEC-007. Hash mode: SvelteKit puts this policy in a <meta> tag on the
		// prerendered pages (index.html, the SPA fallback, and via
		// sync-profile-shell.ts every function-rendered profile page) with the
		// sha256 of its own inline bootstrap script; the first hash below is
		// app.html's classList script. No 'unsafe-inline' for scripts — an
		// injected <script> does not run. frame-ancestors cannot live in a
		// meta tag; firebase.json and publicWeb.ts carry it as a header.
		csp: {
			mode: 'hash',
			directives: {
				'default-src': ['self'],
				'script-src': [
					'https://appleid.cdn-apple.com/appleauth/static/jsapi/',
					'self',
					'sha256-/x7W7R75k8Roq0WaVRQX9blP4OufE5xbAdzklGxsgpw=',
					'https://www.google.com/recaptcha/',
					'https://www.gstatic.com/recaptcha/',
					// Cloudflare Web Analytics beacon, injected at the edge into HTML
					// served through book.ankile.com (owner decision 2026-08-31);
					// cookieless, reports to cloudflareinsights.com below.
					'https://static.cloudflareinsights.com'
				],
				// 41 style="" attributes in components and the profile snapshot's
				// <style> block; style injection is a cosmetic vector, scripts are
				// the one that matters.
				'style-src': ['self', 'unsafe-inline'],
				// Covers come from whatever host the metadata source names
				// (five origins in prod today); pinning them would break the next
				// source. https-only is the meaningful line.
				'img-src': ['self', 'data:', 'https:'],
				'font-src': ['self'],
				'connect-src': [
					'self',
					'https://firestore.googleapis.com',
					'https://identitytoolkit.googleapis.com',
					'https://securetoken.googleapis.com',
					'https://firebaseinstallations.googleapis.com',
					'https://content-firebaseappcheck.googleapis.com',
					'https://firebaseappcheck.googleapis.com',
					'https://europe-west1-book-tracker-d8f24.cloudfunctions.net',
					'https://api.nb.no',
					'https://openlibrary.org',
					'https://www.google.com/recaptcha/',
					'https://cloudflareinsights.com',
					...emulatorConnectSrc
				],
				'frame-src': [
					'https://www.google.com/recaptcha/',
					'https://recaptcha.google.com/recaptcha/'
				],
				'worker-src': ['self'],
				'manifest-src': ['self'],
				'object-src': ['none'],
				'base-uri': ['none'],
				'form-action': ['self']
			}
		}
	}
};

export default config;
