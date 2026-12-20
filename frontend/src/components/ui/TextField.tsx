import { forwardRef, useId, type InputHTMLAttributes, type ReactNode } from 'react';
import './TextField.css';

export interface TextFieldProps extends InputHTMLAttributes<HTMLInputElement> {
  label: string;
  error?: string;
  helperText?: string;
  trailingAction?: ReactNode;
}

/** Accessible labeled input field with optional trailing control and inline error message. */
export const TextField = forwardRef<HTMLInputElement, TextFieldProps>(function TextField(
  { label, error, helperText, trailingAction, id, className = '', ...inputProps },
  ref,
) {
  const generatedId = useId();
  const inputId = id ?? generatedId;
  const errorId = `${inputId}-error`;
  const helperId = `${inputId}-helper`;

  const describedBy = [
    error ? errorId : null,
    helperText ? helperId : null,
    inputProps['aria-describedby'],
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={`dogear-field ${className}`}>
      <label className="dogear-field__label" htmlFor={inputId}>
        {label}
      </label>
      <div
        className={`dogear-field__control ${error ? 'dogear-field__control--error' : ''}`}
      >
        <input
          ref={ref}
          id={inputId}
          className="dogear-field__input"
          aria-invalid={error ? 'true' : undefined}
          aria-describedby={describedBy || undefined}
          {...inputProps}
        />
        {trailingAction ? (
          <div className="dogear-field__trailing">{trailingAction}</div>
        ) : null}
      </div>
      {error ? (
        <p id={errorId} className="dogear-field__error" role="alert">
          <span aria-hidden="true">!</span> {error}
        </p>
      ) : null}
      {helperText ? (
        <p id={helperId} className="dogear-field__helper">
          {helperText}
        </p>
      ) : null}
    </div>
  );
});
