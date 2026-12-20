import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Button } from '../../components/ui/Button';
import { TextField } from '../../components/ui/TextField';
import { ApiError } from '../../lib/http';
import {
  createFolder,
  renameFolder,
  type FolderItem,
} from './libraryApi';

export type FolderDialogMode =
  | { kind: 'create'; parentId: string | null; parentName?: string }
  | { kind: 'rename'; folder: FolderItem }
  | null;

export interface FolderDialogProps {
  mode: FolderDialogMode;
  onSuccess: (folder: FolderItem) => void;
  onCancel: () => void;
}

/** Accessible native dialog for creating or renaming a folder with inline error handling. */
export function FolderDialog({ mode, onSuccess, onCancel }: FolderDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const titleId = useId();

  const [name, setName] = useState('');
  const [nameError, setNameError] = useState('');
  const [submitError, setSubmitError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }

    if (mode) {
      openerRef.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      setName(mode.kind === 'rename' ? mode.folder.name : '');
      setNameError('');
      setSubmitError('');
      if (!dialog.open && typeof dialog.showModal === 'function') {
        dialog.showModal();
      }
      inputRef.current?.focus();
    } else {
      if (dialog.open && typeof dialog.close === 'function') {
        dialog.close();
      }
      if (openerRef.current && openerRef.current.isConnected) {
        openerRef.current.focus();
      }
      openerRef.current = null;
    }
  }, [mode]);

  if (!mode) {
    return null;
  }

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSubmitting) {
      return;
    }

    const trimmed = name.trim();
    if (!trimmed) {
      setNameError('Enter a folder name.');
      return;
    }

    setNameError('');
    setSubmitError('');
    setIsSubmitting(true);

    try {
      const saved =
        mode.kind === 'create'
          ? await createFolder({ name: trimmed, parentId: mode.parentId })
          : await renameFolder(mode.folder.id, trimmed);
      onSuccess(saved);
    } catch (error) {
      if (error instanceof ApiError) {
        setSubmitError(error.message);
      } else {
        setSubmitError('Unable to save folder right now. Please try again.');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="dogear-card dogear-card--neutral dogear-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        if (!isSubmitting) {
          onCancel();
        }
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current && !isSubmitting) {
          onCancel();
        }
      }}
    >
      <div className="dogear-dialog__header">
        <h2 id={titleId} className="dogear-dialog__title">
          {mode.kind === 'create' ? 'New folder' : 'Rename folder'}
        </h2>
        <button
          type="button"
          className="dogear-dialog__close"
          aria-label="Close dialog"
          disabled={isSubmitting}
          onClick={onCancel}
        >
          ✕
        </button>
      </div>

      <form className="dogear-dialog-form" onSubmit={handleSubmit} noValidate>
        {mode.kind === 'create' ? (
          <p className="dogear-dialog-form__context">
            Location: <strong>{mode.parentName ?? 'Library root'}</strong>
          </p>
        ) : null}

        {submitError ? (
          <div className="dogear-dialog__error" role="alert">
            <span aria-hidden="true">!</span>
            <p>{submitError}</p>
          </div>
        ) : null}

        <TextField
          ref={inputRef}
          label="Folder name"
          name="folder_name"
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            if (nameError) {
              setNameError('');
            }
          }}
          error={nameError}
          disabled={isSubmitting}
          required
        />

        <div className="dogear-dialog__actions">
          <Button
            variant="secondary"
            disabled={isSubmitting}
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={isSubmitting}
            aria-busy={isSubmitting || undefined}
          >
            {isSubmitting
              ? 'Saving…'
              : mode.kind === 'create'
                ? 'Create folder'
                : 'Save name'}
          </Button>
        </div>
      </form>
    </dialog>
  );
}
