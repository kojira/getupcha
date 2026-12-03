// Tiny string table: Japanese when the browser prefers it, English otherwise.
const en = {
  title: 'Nostr Call',
  tagline: 'Group voice calls in your browser. No accounts, no servers of our own.',
  newCall: 'New call',
  joinCall: 'Join call',
  yourName: 'Your name',
  namePlaceholder: 'e.g. Alice',
  privacy:
    'Calls are peer-to-peer. Relays only see encrypted signalling. Your IP is visible to the other participants.',
  copyLink: 'Copy invite link',
  copied: 'Copied!',
  shareHint: 'Send this link to the people you want to talk with. Anyone with the link can join.',
  mute: 'Mute',
  unmute: 'Unmute',
  cameraOn: 'Camera on',
  cameraOff: 'Camera off',
  leave: 'Leave',
  you: 'You',
  host: 'Host',
  waiting: 'Waiting for others to join…',
  connecting: 'Connecting…',
  connected: 'Connected',
  noPath: (name: string) => `Couldn't connect to ${name} (no direct path)`,
  retry: 'Retry',
  tooMany: (n: number) =>
    `${n} people are in this call. Calls work best with up to 5 people; audio may break up beyond that.`,
  settings: 'Settings',
  relays: 'Relays (one per line)',
  save: 'Save',
  reset: 'Reset to defaults',
  relayStatus: (open: number, total: number) => `Relays: ${open}/${total} connected`,
  micError: 'Could not access the microphone. Check the browser permission and try again.',
  cameraError: 'Could not access the camera.',
  tapAudio: 'Tap to enable audio',
  badLink: 'This call link is invalid.',
  leftCall: 'You left the call.',
  backHome: 'Back to start',
};

const ja: typeof en = {
  title: 'Nostr Call',
  tagline: 'ブラウザだけでグループ通話。アカウントも専用サーバーも不要です。',
  newCall: '新しい通話',
  joinCall: '通話に参加',
  yourName: 'あなたの名前',
  namePlaceholder: '例：たろう',
  privacy:
    '通話は参加者どうしで直接つながります。リレーが見るのは暗号化された接続情報だけです。あなたの IP アドレスは他の参加者に見えます。',
  copyLink: '招待リンクをコピー',
  copied: 'コピーしました',
  shareHint: '話したい相手にこのリンクを送ってください。リンクを知っている人は誰でも参加できます。',
  mute: 'ミュート',
  unmute: 'ミュート解除',
  cameraOn: 'カメラをオン',
  cameraOff: 'カメラをオフ',
  leave: '退出',
  you: 'あなた',
  host: 'ホスト',
  waiting: '他の参加者を待っています…',
  connecting: '接続中…',
  connected: '接続済み',
  noPath: (name: string) => `${name} さんとつながりませんでした（直接の経路がありません）`,
  retry: '再試行',
  tooMany: (n: number) => `参加者が ${n} 人です。快適に話せるのは 5 人くらいまでです。音が途切れることがあります。`,
  settings: '設定',
  relays: 'リレー（1行に1つ）',
  save: '保存',
  reset: '初期設定に戻す',
  relayStatus: (open: number, total: number) => `リレー：${open}/${total} 接続中`,
  micError: 'マイクを使えませんでした。ブラウザの許可を確認して、もう一度お試しください。',
  cameraError: 'カメラを使えませんでした。',
  tapAudio: 'タップして音声を有効にする',
  badLink: 'この通話リンクは正しくありません。',
  leftCall: '通話から退出しました。',
  backHome: '最初に戻る',
};

export type Strings = typeof en;

export function pickStrings(lang: string | undefined): Strings {
  return lang && lang.toLowerCase().startsWith('ja') ? ja : en;
}

export const t: Strings = pickStrings(typeof navigator !== 'undefined' ? navigator.language : undefined);
