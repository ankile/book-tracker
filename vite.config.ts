import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig({
	plugins: [sveltekit()],
	build: {
		rollupOptions: {
			output: {
				// Keep the large Firestore SDK separate from Auth and application
				// code even when shared listener wrappers change Rollup's grouping.
				// Put shared @firebase core packages in their own chunk so Rollup
				// never hoists FirebaseError into firebase-firestore (which would
				// drag 559 KiB of Firestore onto signed-out / via authFailure.ts).
				manualChunks(id) {
					if (id.includes('/node_modules/@firebase/firestore/')) return 'firebase-firestore';
					if (
						id.includes('/node_modules/@firebase/app/') ||
						id.includes('/node_modules/@firebase/util/') ||
						id.includes('/node_modules/@firebase/component/') ||
						id.includes('/node_modules/@firebase/logger/')
					) return 'firebase-core';
				}
			}
		}
	}
});
