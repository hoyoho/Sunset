(() => {
  'use strict';

  const newFileModalEl = document.getElementById('new-file-modal');
  const newFileTitleEl = document.getElementById('new-file-title');
  const newFileLabelEl = document.getElementById('new-file-label');
  const newFileHintEl = document.getElementById('new-file-hint');
  const newFileInputEl = document.getElementById('new-file-input');
  const newFileErrorEl = document.getElementById('new-file-error');
  const newFileSubmitEl = document.getElementById('new-file-submit');
  const newFileCancelEl = document.getElementById('new-file-cancel');

  let deps = null;
  let creatingFile = false;
  let newFileParent = null;
  let newFileMode = 'file';
  let dialogSeq = 0;
  let initialized = false;

  function showNewFileError(message) {
    if (!newFileErrorEl) return;
    newFileErrorEl.textContent = message;
    newFileErrorEl.hidden = false;
  }

  function hide() {
    dialogSeq += 1;
    window.SunsetDialogs?.close(newFileModalEl);
    if (newFileErrorEl) {
      newFileErrorEl.hidden = true;
      newFileErrorEl.textContent = '';
    }
    newFileParent = null;
    newFileMode = 'file';
    creatingFile = false;
    if (newFileSubmitEl) newFileSubmitEl.disabled = false;
  }

  async function show(parent = deps?.getSelectedFolder?.(), mode = 'file') {
    const rootDirectory = deps?.getRootDirectory?.();
    if (!rootDirectory) {
      deps?.showToast?.('请先通过「文件 → 打开目录」选择根目录');
      return;
    }
    if (!parent) {
      deps?.showToast?.('请先在左侧选择文件夹');
      return;
    }

    const seq = ++dialogSeq;
    const selectedFolder = deps?.getSelectedFolder?.();
    const currentDocStatus = deps?.getCurrentDocStatus?.();
    const status = parent === selectedFolder ? currentDocStatus : undefined;

    let caps = null;
    try {
      caps = await window.sunset.getCapabilities(
        rootDirectory,
        parent.path,
        status
      );
    } catch {
      caps = null;
    }
    if (seq !== dialogSeq || deps?.getRootDirectory?.() !== rootDirectory) return;

    const canCreate =
      caps?.state?.canCreateDocument ??
      (parent === selectedFolder
        ? currentDocStatus === null || currentDocStatus === 'editable'
        : true);
    if (!canCreate) {
      deps?.showToast?.(
        mode === 'directory' ? '当前状态不可新增目录' : '当前状态不可新增文件'
      );
      return;
    }
    if (mode !== 'directory' && caps?.capabilities?.createFile === false) {
      deps?.showToast?.('当前目录不支持新增文件');
      return;
    }

    newFileMode = mode;
    newFileParent = parent;
    newFileTitleEl.textContent =
      mode === 'directory' ? '新增目录' : '新增文件';
    newFileLabelEl.textContent =
      mode === 'directory' ? '目录名称' : '文件名称';
    newFileHintEl.textContent =
      mode === 'directory'
        ? `将在「${parent.name}」下新增目录`
        : `将在「${parent.name}」下新增文件`;
    newFileInputEl.value = '';
    newFileErrorEl.hidden = true;
    newFileErrorEl.textContent = '';
    window.SunsetDialogs?.open(newFileModalEl);
    newFileInputEl.focus();
  }

  async function submitNewFile() {
    const rootDirectory = deps?.getRootDirectory?.();
    if (creatingFile || !rootDirectory) return;

    const parent = newFileParent || deps?.getSelectedFolder?.();
    if (!parent) return;

    const name = newFileInputEl.value.trim();
    if (!name) {
      showNewFileError(
        newFileMode === 'directory' ? '请输入目录名称' : '请输入文件名称'
      );
      newFileInputEl.focus();
      return;
    }

    const seq = dialogSeq;
    const mode = newFileMode;
    creatingFile = true;
    newFileSubmitEl.disabled = true;

    let createdDoc = null;
    try {
      if (mode === 'directory') {
        const result = await window.sunset.createDirectory(
          rootDirectory,
          parent.path,
          name
        );
        if (deps?.getRootDirectory?.() !== rootDirectory) return;
        if (seq === dialogSeq) hide();
        deps?.showToast?.(`已创建目录 ${result.name}`);
        deps?.expandAndRefreshTree?.(parent.path);
        return;
      }

      const result = await window.sunset.createMarkdown(
        rootDirectory,
        parent.path,
        name
      );
      if (deps?.getRootDirectory?.() !== rootDirectory) return;
      createdDoc = result;
      if (seq === dialogSeq) hide();
      deps?.showToast?.(`已创建 ${result.fileName}`);
    } catch (error) {
      if (seq === dialogSeq && !newFileModalEl.hidden) {
        showNewFileError(deps?.errorText?.(error) || String(error));
      } else if (deps?.getRootDirectory?.() === rootDirectory) {
        deps?.showToast?.(`创建失败：${deps?.errorText?.(error) || String(error)}`);
      }
    } finally {
      if (seq === dialogSeq) {
        creatingFile = false;
        newFileSubmitEl.disabled = false;
      }
    }

    if (createdDoc && deps?.getRootDirectory?.() === rootDirectory) {
      try {
        await deps?.onFileCreated?.(parent.path, createdDoc.folderPath);
      } catch (error) {
        deps?.showToast?.(`打开新建文档失败：${deps?.errorText?.(error) || String(error)}`);
      }
    }
  }

  function bindEventsOnce() {
    if (initialized) return;
    initialized = true;

    newFileCancelEl?.addEventListener('click', hide);
    newFileSubmitEl?.addEventListener('click', submitNewFile);

    newFileInputEl?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        submitNewFile();
      }
    });

    newFileModalEl?.addEventListener('pointerdown', (event) => {
      if (event.target === newFileModalEl) hide();
    });
  }

  function init(options) {
    deps = options;
    bindEventsOnce();
  }

  window.SunsetFileDialogs = {
    init,
    show,
    hide,
    getElement: () => newFileModalEl,
  };
})();
