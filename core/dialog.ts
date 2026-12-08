/**
 * Dialog chunk (lazy-loaded).
 * Native alert/confirm bridges + toast.
 */

export interface DialogOptions {
  title?: string;
  message: string;
  okText?: string;
  cancelText?: string;
}

let dialogResolver: ((value: boolean) => void) | null = null;

(window as any).onNativeDialogResult = function (confirmed: boolean) {
  if (dialogResolver) { dialogResolver(confirmed); dialogResolver = null; }
};

/**
 * Shows a transient toast message.
 *
 * @param message  - Text to display.
 * @param duration - Duration in milliseconds (default `3000`).
 */
export function showToast(message: string, duration: number = 3000): void {
  if (typeof window !== "undefined" && (window as any).Android?.showToast) {
    (window as any).Android.showToast(message);
    return;
  }
  const toast = document.createElement("div");
  toast.textContent = message;
  Object.assign(toast.style, {
    position: "fixed", bottom: "24px", left: "50%", transform: "translateX(-50%)",
    background: "rgba(0,0,0,0.85)", color: "white", padding: "10px 14px",
    borderRadius: "8px", zIndex: 9999, fontSize: "14px",
  });
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), duration);
}

/**
 * Hook providing native alert/confirm dialogs as promises.
 *
 * @example
 * const dialog = useDialog();
 * if (await dialog.confirm({ title: "Delete?", message: "Sure?" })) removeItem();
 */
export function useDialog() {
  if (typeof window !== "undefined" && (window as any).Android?.showDialog) {
    return {
      alert({ title = "", message, okText = "OK" }: DialogOptions): Promise<void> {
        return new Promise<void>((resolve) => {
          dialogResolver = () => resolve();
          (window as any).Android.showDialog(title, message, okText, "");
        });
      },
      confirm({ title = "", message, okText = "OK", cancelText = "Cancel" }: DialogOptions): Promise<boolean> {
        return new Promise<boolean>((resolve) => {
          dialogResolver = resolve;
          (window as any).Android.showDialog(title, message, okText, cancelText);
        });
      },
    };
  }
  return {
    alert({ title = "", message }: DialogOptions): Promise<void> {
      window.alert(title ? `${title}\n\n${message}` : message);
      return Promise.resolve();
    },
    confirm({ title = "", message }: DialogOptions): Promise<boolean> {
      return Promise.resolve(window.confirm(title ? `${title}\n\n${message}` : message));
    },
  };
}