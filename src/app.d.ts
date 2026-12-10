// See https://kit.svelte.dev/docs/types#app
// for information about these interfaces
import "vite-plugin-pwa/pwa-assets";

declare global {
  namespace App {
    // interface Error {}
    // interface Locals {}
    // interface PageData {}
    // interface Platform {}

    interface PageState {
      dialogOpen?: {
        id: string;
        mediaView?: {
          imageUrls: string[];
          originalIndices: number[];
          currentIndex: number;
        };
      };
      viewIndex?: number;
    }
  }
  /// <reference types="svelte" />

  /** Set by vite.config.ts: the push pilot build (`vite build --mode pilot`). */
  const __PUSH_PILOT__: boolean;
  /** Set by vite.config.ts: the pilot's gateway origin, "" outside the pilot build. */
  const __PUSH_PILOT_GATEWAY__: string;
}

// SvelteKitのNavigationTargetを拡張
declare module "$app/navigation" {
  interface NavigationTarget {
    state?: App.PageState;
  }
}

export {};
