import { useTranslation } from "react-i18next";
import { Button, ModalDialog } from "../primitives";

interface ConfirmDialogProps {
  title: string;
  message: string;
  onConfirm: () => void;
  onCancel: () => void;
  /** 给测试用：整窗覆盖层（比如设置）自己也是 role=dialog，没有 testid 就分不清两层 */
  testId?: string;
}

export function ConfirmDialog({ title, message, onConfirm, onCancel, testId }: ConfirmDialogProps) {
  const { t } = useTranslation("common");

  return (
    <ModalDialog
      title={title}
      onClose={onCancel}
      closeLabel={t("cancel")}
      size="sm"
      showCloseButton={false}
      data-testid={testId}
      bodyClassName="px-4 py-4"
      footer={
        <>
          <Button size="md" variant="secondary" onClick={onCancel}>
            {t("cancel")}
          </Button>
          <Button size="md" variant="danger" onClick={onConfirm}>
            {t("delete")}
          </Button>
        </>
      }
    >
      <p className="text-sm text-text-secondary">{message}</p>
    </ModalDialog>
  );
}
