// Only media made for this distribution can be part of a release bundle.
const assets = import.meta.glob<string>("../../assets/whats-new/deepseek-bot-*.{webp,mp4}", {
  eager: true, query: "?url", import: "default",
});

export function releaseMedia(file: string): string | undefined {
  return assets[`../../assets/whats-new/deepseek-bot-${file}`];
}
