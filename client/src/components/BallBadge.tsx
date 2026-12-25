import type { BallMessage } from '../hooks/useMatchSocket';

export function getBallLabel(ball: BallMessage): string {
  if (ball.wicket) return 'W';
  if (ball.extraType === 'wide') return 'Wd';
  if (ball.extraType === 'no-ball') return ball.runs > 0 ? `Nb+${ball.runs}` : 'Nb';
  if (ball.extraType === 'bye') return `B${ball.extras}`;
  if (ball.extraType === 'leg-bye') return `Lb${ball.extras}`;
  if (ball.runs === 0) return '•';
  return String(ball.runs);
}

export function getBallBadgeClasses(ball: BallMessage): string {
  if (ball.wicket) {
    return 'bg-rose-600 text-white border-rose-700 dark:bg-rose-500 dark:border-rose-400';
  }
  if (ball.runs === 6) {
    return 'bg-violet-600 text-white border-violet-700 dark:bg-violet-500 dark:border-violet-400';
  }
  if (ball.runs === 4) {
    return 'bg-emerald-600 text-white border-emerald-700 dark:bg-emerald-500 dark:border-emerald-400';
  }
  if (ball.extraType === 'wide' || ball.extraType === 'no-ball') {
    return 'bg-amber-100 text-amber-900 border-amber-300 dark:bg-amber-950/80 dark:text-amber-200 dark:border-amber-700';
  }
  if (ball.runs > 0 || ball.extras > 0) {
    return 'bg-slate-200 text-slate-900 border-slate-300 dark:bg-slate-700 dark:text-slate-100 dark:border-slate-600';
  }
  return 'bg-white text-slate-500 border-slate-200 dark:bg-slate-900 dark:text-slate-400 dark:border-slate-700';
}

interface BallBadgeProps {
  ball: BallMessage;
  size?: 'sm' | 'md';
}

export function getBallScreenReaderText(ball: BallMessage): string {
  if (ball.wicket) return ball.wicketType ? `Wicket (${ball.wicketType})` : 'Wicket';
  if (ball.extraType === 'wide') return 'Wide';
  if (ball.extraType === 'no-ball') return ball.runs > 0 ? `No ball plus ${ball.runs} runs` : 'No ball';
  if (ball.extraType === 'bye') return `${ball.extras} ${ball.extras === 1 ? 'bye' : 'byes'}`;
  if (ball.extraType === 'leg-bye') return `${ball.extras} ${ball.extras === 1 ? 'leg bye' : 'leg byes'}`;
  if (ball.runs === 6) return 'Six';
  if (ball.runs === 4) return 'Four';
  if (ball.runs === 0) return 'Dot ball';
  return `${ball.runs} ${ball.runs === 1 ? 'run' : 'runs'}`;
}

export function BallBadge({ ball, size = 'md' }: BallBadgeProps) {
  const label = getBallLabel(ball);
  const srText = getBallScreenReaderText(ball);
  const colorClasses = getBallBadgeClasses(ball);
  const sizeClasses =
    size === 'sm'
      ? label.length > 2
        ? 'h-7 min-w-[1.75rem] px-1.5 text-[11px]'
        : 'h-7 w-7 text-xs'
      : label.length > 2
        ? 'h-10 min-w-[2.5rem] px-2 text-xs'
        : 'h-10 w-10 text-sm';

  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center rounded-full border font-bold tabular-nums shadow-sm ${sizeClasses} ${colorClasses}`}
      title={`Over ${ball.over - 1}.${ball.ball}: ${srText}`}
    >
      <span aria-hidden="true">{label}</span>
      <span className="sr-only">{srText}</span>
    </span>
  );
}
