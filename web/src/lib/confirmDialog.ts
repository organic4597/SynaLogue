export interface ConfirmOptions {
  title: string;
  message: string;
  confirmLabel: string;
  /** 되돌리기 어려운 동작은 버튼을 위험 색으로 표시한다. */
  danger?: boolean;
}

/**
 * window.confirm 대신 쓰는 확인 창. 기본 포커스는 취소이고 Esc, 바깥 클릭, 화면 이동은 취소다.
 * 기본 창과 달리 열려 있는 동안 스크립트가 멈추지 않으므로, 호출한 쪽은 대상이 그대로인지 확인해야 한다.
 */
export function confirmDialog({ title, message, confirmLabel, danger }: ConfirmOptions): Promise<boolean> {
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}) =>
    Object.assign(document.createElement(tag), props);

  const dialog = el('dialog', { className: 'creation-dialog confirm-dialog' });
  dialog.setAttribute('role', 'alertdialog');
  dialog.setAttribute('aria-labelledby', 'confirm-dialog-title');
  dialog.setAttribute('aria-describedby', 'confirm-dialog-message');

  const cancel = el('button', { type: 'button', textContent: '취소', autofocus: true });
  const accept = el('button', { type: 'button', textContent: confirmLabel, className: danger ? 'danger' : 'primary' });
  const actions = el('div', { className: 'row' });
  actions.append(cancel, accept);
  dialog.append(
    el('h2', { id: 'confirm-dialog-title', textContent: title }),
    el('p', { id: 'confirm-dialog-message', textContent: message }),
    actions,
  );

  return new Promise((resolve) => {
    const finish = (value: boolean) => {
      window.removeEventListener('hashchange', dismiss);
      if (dialog.open) dialog.close(); // 닫으면 이전 포커스가 돌아온다.
      dialog.remove();
      resolve(value);
    };
    const dismiss = () => finish(false);
    cancel.onclick = dismiss;
    accept.onclick = () => finish(true);
    dialog.oncancel = (event) => {
      event.preventDefault();
      dismiss();
    };
    dialog.onclick = (event) => {
      if (event.target === dialog) dismiss();
    };
    // 뒤 화면의 단축키와 포커스 가두기가 창 안의 키 입력을 가로채지 않게 한다.
    dialog.onkeydown = (event) => event.stopPropagation();
    window.addEventListener('hashchange', dismiss);
    document.body.append(dialog);
    dialog.showModal();
  });
}
