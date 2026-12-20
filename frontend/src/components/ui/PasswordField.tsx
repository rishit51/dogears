import { forwardRef, useState } from 'react';
import { TextField, type TextFieldProps } from './TextField';
import './PasswordField.css';

export type PasswordFieldProps = Omit<TextFieldProps, 'type' | 'trailingAction'>;

/** Accessible password input with a built-in Show/Hide visibility toggle. */
export const PasswordField = forwardRef<HTMLInputElement, PasswordFieldProps>(
  function PasswordField({ disabled, ...props }, ref) {
    const [visible, setVisible] = useState(false);

    return (
      <TextField
        ref={ref}
        type={visible ? 'text' : 'password'}
        disabled={disabled}
        trailingAction={
          <button
            type="button"
            className="dogear-password-toggle"
            onClick={() => setVisible((prev) => !prev)}
            aria-pressed={visible}
            aria-label={visible ? 'Hide password' : 'Show password'}
            disabled={disabled}
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              {visible ? (
                <>
                  <path d="M17.94 17.94A10.94 10.94 0 0 1 12 20c-6.5 0-10-8-10-8a19.9 19.9 0 0 1 5.06-6.94" />
                  <path d="M9.9 4.24A10.94 10.94 0 0 1 12 4c6.5 0 10 8 10 8a19.9 19.9 0 0 1-3.17 4.49" />
                  <path d="M1 1l22 22" />
                </>
              ) : (
                <>
                  <path d="M2 12s3.5-8 10-8 10 8 10 8-3.5 8-10 8-10-8-10-8Z" />
                  <circle cx="12" cy="12" r="3" />
                </>
              )}
            </svg>
            <span className="dogear-password-toggle__text">
              {visible ? 'Hide' : 'Show'}
            </span>
          </button>
        }
        {...props}
      />
    );
  },
);
