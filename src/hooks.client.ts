import { listenPushMessages } from "#lib/push/lazy.ts";

// プッシュ通知（nostr-push）: Service Worker のメッセージ（起動中の通知タップ等）を
// アプリのマウントより前から受け取る（後から追加したリスナーはそれまでの分を受け取れない）
listenPushMessages();
