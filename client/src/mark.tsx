export function NestMark({ size = 36 }: { size?: number }) {
  return (
    <svg className="mark" width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      <rect width="64" height="64" rx="18" fill="currentColor" />
      <path d="M14 40c2.2 8 10 13 18 13s15.8-5 18-13" fill="none" stroke="#f3e2b8" strokeWidth="3.5" strokeLinecap="round" />
      <path d="M18 37c1.8 5.2 7.2 8.5 14 8.5S44.2 42.2 46 37" fill="none" stroke="#f2c14e" strokeWidth="3" strokeLinecap="round" />
      <circle cx="32" cy="25" r="5" fill="#f2c14e" />
    </svg>
  );
}

export function LockIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true">
      <rect x="5" y="10" width="14" height="10" rx="2" fill="none" stroke="currentColor" strokeWidth="1.8" />
      <path d="M8 10V8a4 4 0 0 1 8 0v2" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}
