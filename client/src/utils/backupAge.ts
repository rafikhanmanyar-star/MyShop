/** "12 min ago", "5 h ago", "3 days ago"; "No backup yet" (WP-12: Settings › Backup, status bar). */
export function ageLabel(hours: number | null): string {
  if (hours == null) return 'No backup yet';
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} min ago`;
  if (hours < 48) return `${Math.round(hours)} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}
