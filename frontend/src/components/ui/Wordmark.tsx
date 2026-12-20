import './Wordmark.css';

interface WordmarkProps {
  as?: 'span' | 'a';
  href?: string;
}

/** Brand wordmark matching the Dogear print-poster display treatment. */
export function Wordmark({ as = 'span', href = '/' }: WordmarkProps) {
  if (as === 'a') {
    return (
      <a className="dogear-wordmark" href={href}>
        <span aria-hidden="true">✸</span> DOGEAR
      </a>
    );
  }

  return (
    <span className="dogear-wordmark">
      <span aria-hidden="true">✸</span> DOGEAR
    </span>
  );
}
