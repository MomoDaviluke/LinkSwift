import { memo, useMemo } from 'react';

const SPARK_WIDTH = 180;
const SPARK_HEIGHT = 22;

function buildSparklinePaths(samples: number[]): {
  linePath: string;
  areaPath: string;
  hasSignal: boolean;
  lastX: number;
  lastY: number;
} {
  const count = Math.max(2, samples.length);
  const maxVal = Math.max(...samples, 0);
  const hasSignal = maxVal > 0;
  const ceiling = hasSignal ? maxVal * 1.12 : 1;
  const stepX = SPARK_WIDTH / (count - 1);

  const points = samples.map((val, idx) => {
    const x = +(idx * stepX).toFixed(2);
    const ratio = hasSignal ? Math.min(1, Math.max(0, val / ceiling)) : 0;
    const y = +(SPARK_HEIGHT - 2.5 - ratio * (SPARK_HEIGHT - 5.5)).toFixed(2);
    return { x, y };
  });

  const linePath = points
    .map((pt, idx) => `${idx === 0 ? 'M' : 'L'}${pt.x} ${pt.y}`)
    .join(' ');
  const last = points[points.length - 1];
  const areaPath = `${linePath} L${last.x} ${SPARK_HEIGHT} L0 ${SPARK_HEIGHT} Z`;

  return { linePath, areaPath, hasSignal, lastX: last.x, lastY: last.y };
}


export const SpeedTrend = memo(function SpeedTrend({ samples }: { samples: number[] }) {
  const spark = useMemo(() => buildSparklinePaths(samples), [samples]);
  return (
  <svg
    className="speed-trend"
    viewBox={`0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}`}
    preserveAspectRatio="none"
    role="img" aria-label="近一分钟总下载速度趋势"
  >
    <defs>
      <linearGradient id="linkswift-spark-fill" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stopColor="var(--spark-fill-top)" />
        <stop offset="100%" stopColor="var(--spark-fill-bottom)" />
      </linearGradient>
    </defs>
    <line
      x1="0"
      y1={SPARK_HEIGHT / 2}
      x2={SPARK_WIDTH}
      y2={SPARK_HEIGHT / 2}
      stroke="var(--hairline-strong)"
      strokeDasharray="2 3"
      strokeOpacity={0.55}
      strokeWidth={0.8}
    />
    {spark.hasSignal && <path d={spark.areaPath} fill="url(#linkswift-spark-fill)" />}
    <path
      d={spark.linePath}
      fill="none"
      stroke="var(--spark-stroke)"
      strokeWidth={spark.hasSignal ? 1.8 : 1.1}
      strokeOpacity={spark.hasSignal ? 0.96 : 0.32}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    {spark.hasSignal && (
      <circle cx={spark.lastX} cy={spark.lastY} r={2.4} fill="var(--spark-stroke)" />
    )}
  </svg>
  );
});
