const SPARK_WIDTH = 180;
const SPARK_HEIGHT = 22;

function buildSparklinePaths(samples: number[]): {
  linePath: string;
  areaPath: string;
  hasSignal: boolean;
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

  return { linePath, areaPath, hasSignal };
}


export function SpeedTrend({ samples }: { samples: number[] }) {
  const spark = buildSparklinePaths(samples);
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
    {spark.hasSignal && <path d={spark.areaPath} fill="url(#linkswift-spark-fill)" />}
    <path
      d={spark.linePath}
      fill="none"
      stroke="var(--spark-stroke)"
      strokeWidth={spark.hasSignal ? 1.6 : 1.1}
      strokeOpacity={spark.hasSignal ? 0.95 : 0.28}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
  );
}
