import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '../../components/ui/Button';
import { ApiError } from '../../lib/http';
import {
  cancelStagedUpload,
  confirmDuplicateUpload,
  startBookUpload,
  UploadCancelledError,
  validateUploadFile,
  type UploadTransferHandle,
} from './uploadsApi';
import './UploadDialog.css';

export interface UploadDialogProps {
  open: boolean;
  folderId: string | null;
  folderName?: string;
  onAccepted: (payload: { bookId: string; filename: string }) => void;
  onOpenExisting: (bookId: string) => void;
  onClose: () => void;
}

type UploadStage =
  | { kind: 'idle' }
  | { kind: 'uploading'; filename: string; percent: number | null }
  | {
      kind: 'duplicate';
      filename: string;
      existingBookId: string;
      uploadId: string;
      expiresAt: string;
      message: string;
    }
  | { kind: 'error'; filename: string; message: string };

function formatExpiry(isoString: string): string | null {
  if (!isoString) {
    return null;
  }
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return date.toLocaleTimeString(undefined, { timeStyle: 'short' });
}

/** Accessible upload dialog with real byte progress, cancellation, duplicate confirmation, and error recovery. */
export function UploadDialog({
  open,
  folderId,
  folderName,
  onAccepted,
  onOpenExisting,
  onClose,
}: UploadDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const transferRef = useRef<UploadTransferHandle | null>(null);
  const titleId = useId();
  const fileInputId = useId();

  const [stage, setStage] = useState<UploadStage>({ kind: 'idle' });
  const [isConfirmPending, setIsConfirmPending] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }

    if (open) {
      openerRef.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      setStage({ kind: 'idle' });
      setIsConfirmPending(false);
      if (!dialog.open && typeof dialog.showModal === 'function') {
        dialog.showModal();
      }
    } else {
      transferRef.current?.cancel();
      transferRef.current = null;
      if (dialog.open && typeof dialog.close === 'function') {
        dialog.close();
      }
      if (openerRef.current && openerRef.current.isConnected) {
        openerRef.current.focus();
      }
      openerRef.current = null;
    }

    return () => {
      transferRef.current?.cancel();
      transferRef.current = null;
    };
  }, [open]);

  if (!open) {
    return null;
  }

  const handleFilePicked = async (file: File | undefined) => {
    if (!file) {
      return;
    }
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }

    const validationError = validateUploadFile(file);
    if (validationError) {
      setStage({
        kind: 'error',
        filename: file.name,
        message: validationError,
      });
      return;
    }

    setStage({ kind: 'uploading', filename: file.name, percent: 0 });
    const handle = startBookUpload({
      file,
      folderId,
      onProgress: (percent) => {
        setStage((prev) =>
          prev.kind === 'uploading' ? { ...prev, percent } : prev,
        );
      },
    });
    transferRef.current = handle;

    try {
      const result = await handle.promise;
      if (transferRef.current === handle) {
        transferRef.current = null;
      }
      if (result.kind === 'accepted') {
        onAccepted({ bookId: result.bookId, filename: file.name });
      } else {
        setStage({
          kind: 'duplicate',
          filename: file.name,
          existingBookId: result.existingBookId,
          uploadId: result.uploadId,
          expiresAt: result.expiresAt,
          message: result.message,
        });
      }
    } catch (error) {
      if (transferRef.current === handle) {
        transferRef.current = null;
      }
      if (error instanceof UploadCancelledError) {
        return;
      }
      setStage({
        kind: 'error',
        filename: file.name,
        message:
          error instanceof ApiError
            ? error.message
            : 'Unable to upload file right now. Please try again.',
      });
    }
  };

  const handleCancelActiveTransfer = () => {
    transferRef.current?.cancel();
    transferRef.current = null;
    onClose();
  };

  const handleUploadAnyway = async () => {
    if (stage.kind !== 'duplicate' || isConfirmPending) {
      return;
    }
    setIsConfirmPending(true);
    try {
      const accepted = await confirmDuplicateUpload(stage.uploadId);
      onAccepted({ bookId: accepted.bookId, filename: stage.filename });
    } catch (error) {
      setStage({
        kind: 'error',
        filename: stage.filename,
        message:
          error instanceof ApiError
            ? error.message
            : 'Unable to confirm duplicate upload. Try uploading again.',
      });
    } finally {
      setIsConfirmPending(false);
    }
  };

  const handleCancelDuplicate = async () => {
    if (stage.kind !== 'duplicate' || isConfirmPending) {
      return;
    }
    setIsConfirmPending(true);
    try {
      await cancelStagedUpload(stage.uploadId);
    } catch {
      // Staged uploads also expire server-side after 15 minutes.
    } finally {
      setIsConfirmPending(false);
      onClose();
    }
  };

  const handleOpenExisting = () => {
    if (stage.kind !== 'duplicate' || isConfirmPending) {
      return;
    }
    const { existingBookId, uploadId } = stage;
    void cancelStagedUpload(uploadId).catch(() => undefined);
    onOpenExisting(existingBookId);
  };

  const requestClose = () => {
    if (isConfirmPending) {
      return;
    }
    if (stage.kind === 'uploading') {
      handleCancelActiveTransfer();
      return;
    }
    if (stage.kind === 'duplicate') {
      void handleCancelDuplicate();
      return;
    }
    onClose();
  };

  const expiryText =
    stage.kind === 'duplicate' ? formatExpiry(stage.expiresAt) : null;

  return (
    <dialog
      ref={dialogRef}
      className="dogear-card dogear-card--neutral dogear-dialog dogear-upload-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        requestClose();
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) {
          requestClose();
        }
      }}
    >
      <div className="dogear-dialog__header">
        <h2 id={titleId} className="dogear-dialog__title">
          Upload a book
        </h2>
        <button
          type="button"
          className="dogear-dialog__close"
          aria-label="Close dialog"
          disabled={isConfirmPending}
          onClick={requestClose}
        >
          ✕
        </button>
      </div>

      <p className="dogear-upload-dialog__meta">
        Destination: <strong>{folderName ?? 'Library root'}</strong> · PDF or
        EPUB up to 125 MB
      </p>

      {stage.kind === 'idle' ? (
        <div className="dogear-upload-dialog__picker">
          <label className="dogear-field__label" htmlFor={fileInputId}>
            Choose a PDF or EPUB file
          </label>
          <input
            ref={fileInputRef}
            id={fileInputId}
            type="file"
            accept=".pdf,.epub,application/pdf,application/epub+zip"
            className="dogear-upload-dialog__file-input"
            onChange={(event) => void handleFilePicked(event.target.files?.[0])}
          />
          <p className="dogear-upload-dialog__hint">
            One file transfers at a time. You can cancel before processing
            begins.
          </p>
        </div>
      ) : null}

      {stage.kind === 'uploading' ? (
        <div className="dogear-upload-dialog__progress">
          <div className="dogear-upload-dialog__progress-row">
            <strong className="dogear-upload-dialog__filename">
              {stage.filename}
            </strong>
            <span className="dogear-tag">
              {stage.percent !== null ? `${stage.percent}%` : 'Uploading…'}
            </span>
          </div>
          <div
            className="dogear-progress-track"
            role="progressbar"
            aria-label={`Uploading ${stage.filename}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={stage.percent ?? undefined}
          >
            <div
              className="dogear-progress-track__fill"
              style={{ width: `${stage.percent ?? 100}%` }}
            />
          </div>
          <div className="dogear-dialog__actions">
            <Button variant="secondary" onClick={handleCancelActiveTransfer}>
              Cancel upload
            </Button>
          </div>
        </div>
      ) : null}

      {stage.kind === 'duplicate' ? (
        <div className="dogear-upload-dialog__duplicate">
          <div className="dogear-inline-status" role="status">
            <p>
              <strong>{stage.filename}</strong>: {stage.message}
            </p>
            {expiryText ? (
              <p className="dogear-upload-dialog__expiry">
                Staged confirmation expires around {expiryText}.
              </p>
            ) : null}
          </div>
          <div className="dogear-upload-dialog__dup-actions">
            <Button
              variant="secondary"
              disabled={isConfirmPending}
              onClick={handleOpenExisting}
            >
              Open existing
            </Button>
            <Button
              variant="primary"
              disabled={isConfirmPending}
              aria-busy={isConfirmPending || undefined}
              onClick={() => void handleUploadAnyway()}
            >
              {isConfirmPending ? 'Creating copy…' : 'Upload anyway'}
            </Button>
            <Button
              variant="secondary"
              disabled={isConfirmPending}
              onClick={() => void handleCancelDuplicate()}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : null}

      {stage.kind === 'error' ? (
        <div className="dogear-upload-dialog__error-box">
          <div className="dogear-dialog__error" role="alert">
            <span aria-hidden="true">!</span>
            <div>
              {stage.filename ? (
                <p className="dogear-upload-dialog__filename">
                  {stage.filename}
                </p>
              ) : null}
              <p>{stage.message}</p>
            </div>
          </div>
          <div className="dogear-dialog__actions">
            <Button variant="secondary" onClick={onClose}>
              Close
            </Button>
            <Button
              variant="primary"
              onClick={() => setStage({ kind: 'idle' })}
            >
              Choose another file
            </Button>
          </div>
        </div>
      ) : null}
    </dialog>
  );
}
