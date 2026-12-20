import { useState } from 'react';
import {
  getBookCoverUrl,
  isBookReadable,
  type BookSummary,
} from './libraryApi';
import './BookCover.css';

const COVER_PALETTE = [
  '#ff96b8',
  '#8dcac3',
  '#f97336',
  '#ffc84d',
  '#aaacee',
  '#8cc9eb',
] as const;

const COVER_SYMBOLS = ['☀', '◉', 'ϟ', '✹', '✳', '≋'] as const;

function hashIndex(id: string, modulo: number): number {
  let sum = 0;
  for (let i = 0; i < id.length; i += 1) {
    sum = (sum * 31 + id.charCodeAt(i)) >>> 0;
  }
  return sum % modulo;
}

function getStatusBadge(status: string): { label: string; icon: string } | null {
  const upper = status.toUpperCase();
  if (upper === 'PENDING' || upper === 'PROCESSING') {
    return { label: 'Processing', icon: '⏳' };
  }
  if (upper === 'FAILED') {
    return { label: 'Failed', icon: '!' };
  }
  if (upper === 'READY_WITH_WARNINGS') {
    return { label: 'Warning', icon: '⚠' };
  }
  return null;
}

export interface BookCoverProps {
  book: BookSummary;
  onClick?: () => void;
  disabled?: boolean;
  draggable?: boolean;
  onDragStart?: (event: React.DragEvent<HTMLButtonElement>) => void;
}

/** Dogear book cover card using real cover artwork when available or typographic fallback. */
export function BookCover({
  book,
  onClick,
  disabled = false,
  draggable = false,
  onDragStart,
}: BookCoverProps) {
  const [imageFailed, setImageFailed] = useState(false);
  const showImage = book.has_cover && !imageFailed;
  const color = COVER_PALETTE[hashIndex(book.id, COVER_PALETTE.length)];
  const symbol = COVER_SYMBOLS[hashIndex(book.id, COVER_SYMBOLS.length)];
  const badge = getStatusBadge(book.processing_status);
  const readable = isBookReadable(book.processing_status);

  return (
    <button
      type="button"
      className={`dogear-card dogear-cover ${
        showImage ? 'dogear-cover--artwork' : ''
      } ${!readable ? 'dogear-cover--unavailable' : ''}`}
      style={showImage ? undefined : { backgroundColor: color }}
      onClick={onClick}
      disabled={disabled}
      draggable={draggable}
      onDragStart={onDragStart}
      aria-label={`${book.title}${book.author ? ` by ${book.author}` : ''}`}
    >
      {showImage ? (
        <img
          src={getBookCoverUrl(book.id)}
          alt=""
          aria-hidden="true"
          className="dogear-cover__img"
          loading="lazy"
          onError={() => setImageFailed(true)}
        />
      ) : (
        <>
          <strong className="dogear-cover__title">{book.title}</strong>
          <i className="dogear-cover__symbol" aria-hidden="true">
            {symbol}
          </i>
          <small className="dogear-cover__author">
            {book.author || book.format.toUpperCase()}
          </small>
        </>
      )}

      {badge ? (
        <span className="dogear-cover__badge">
          <span aria-hidden="true">{badge.icon}</span> {badge.label}
        </span>
      ) : null}
    </button>
  );
}
