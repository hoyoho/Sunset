(() => {
  'use strict';

  let deps = null;
  let folderNodes = [];
  let expandedPaths = new Set();
  let treeRefreshToken = 0;

  function createFolderIcon() {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    svg.classList.add('tree-icon');

    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute(
      'd',
      'M1.5 3.5h4.2l1.4 1.6h7.4v7.4a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z'
    );
    svg.append(path);
    return svg;
  }

  function buildTreeNodes(nodes) {
    const container = document.createElement('div');
    container.className = 'tree-children';
    const rootDirectory = deps.getRootDirectory();
    const selectedFolder = deps.getSelectedFolder();

    for (const node of nodes) {
      const wrapper = document.createElement('div');
      wrapper.className = 'tree-node';

      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'tree-row';
      row.dataset.path = node.path;
      if (selectedFolder && selectedFolder.path === node.path) {
        row.classList.add('active');
        row.setAttribute('aria-current', 'page');
      }
      if (node.children.length) {
        row.setAttribute('aria-expanded', String(expandedPaths.has(node.path)));
      }

      const caret = document.createElement('span');
      caret.className = 'tree-caret';
      if (node.children.length === 0) {
        caret.classList.add('empty');
      } else if (expandedPaths.has(node.path)) {
        caret.classList.add('open');
      }

      const icon = createFolderIcon();

      const label = document.createElement('span');
      label.className = 'tree-label';
      label.textContent = node.name;

      row.append(caret, icon, label);
      row.addEventListener('click', (event) => {
        if (event.target.closest('.tree-caret') && node.children.length) {
          if (expandedPaths.has(node.path)) expandedPaths.delete(node.path);
          else expandedPaths.add(node.path);
          render();
        } else {
          deps.onFolderClick(node);
        }
      });
      row.addEventListener('contextmenu', (event) => {
        if (!rootDirectory) return;
        const segments = deps.pathSegmentsUnderRoot(node.path);
        if (segments.length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        deps.showContextMenu(node, event, {
          depth: segments.length,
        });
      });
      wrapper.append(row);

      if (node.children.length > 0 && expandedPaths.has(node.path)) {
        wrapper.append(buildTreeNodes(node.children));
      }

      container.append(wrapper);
    }

    return container;
  }

  function render() {
    if (!deps?.folderTreeEl) return;
    const focusedPath = document.activeElement?.closest?.('.tree-row')?.dataset.path;
    deps.hideMenu();
    deps.folderTreeEl.replaceChildren();

    const rootDirectory = deps.getRootDirectory();
    if (!rootDirectory || folderNodes.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'tree-empty';
      empty.textContent = rootDirectory ? '文件列表为空' : '未打开目录';
      deps.folderTreeEl.append(empty);
      return;
    }

    deps.folderTreeEl.append(buildTreeNodes(folderNodes));
    if (focusedPath) {
      deps.folderTreeEl
        .querySelector(`[data-path="${CSS.escape(focusedPath)}"]`)
        ?.focus({ preventScroll: true });
    }
  }

  function expandPathTo(targetPath, nodes = folderNodes, ancestors = []) {
    for (const node of nodes) {
      if (node.path === targetPath) {
        for (const ancestor of ancestors) expandedPaths.add(ancestor);
        return true;
      }
      if (expandPathTo(targetPath, node.children, [...ancestors, node.path])) {
        return true;
      }
    }
    return false;
  }

  function findNodeByPath(targetPath, nodes = folderNodes) {
    for (const node of nodes) {
      if (node.path === targetPath) return node;
      const found = findNodeByPath(targetPath, node.children);
      if (found) return found;
    }
    return null;
  }

  async function refresh() {
    const token = ++treeRefreshToken;
    const targetRoot = deps.getRootDirectory();
    if (!targetRoot || !window.sunset) {
      folderNodes = [];
      render();
      return;
    }

    try {
      const nextNodes = await window.sunset.listFolders(targetRoot);
      if (token !== treeRefreshToken || deps.getRootDirectory() !== targetRoot) return;
      folderNodes = nextNodes;
    } catch (error) {
      if (token !== treeRefreshToken || deps.getRootDirectory() !== targetRoot) return;
      folderNodes = [];
      deps.showToast(`读取文件夹失败：${deps.errorText(error)}`);
    }

    render();
  }

  function init(options) {
    deps = options;
    deps.folderTreeEl?.addEventListener('keydown', (event) => {
      const row = event.target.closest('.tree-row');
      if (!row || event.altKey || event.ctrlKey || event.metaKey) return;
      const rows = [...deps.folderTreeEl.querySelectorAll('.tree-row')];
      const index = rows.indexOf(row);
      let target;
      switch (event.key) {
        case 'ArrowDown':
          target = rows[index + 1];
          break;
        case 'ArrowUp':
          target = rows[index - 1];
          break;
        case 'Home':
          target = rows[0];
          break;
        case 'End':
          target = rows.at(-1);
          break;
        case 'ArrowRight':
          if (row.getAttribute('aria-expanded') === 'false') {
            row.querySelector('.tree-caret').click();
          } else if (row.getAttribute('aria-expanded') === 'true') {
            target = rows[index + 1];
          }
          break;
        case 'ArrowLeft':
          if (row.getAttribute('aria-expanded') === 'true') {
            row.querySelector('.tree-caret').click();
          } else {
            target = row.parentElement.parentElement
              .closest('.tree-node')
              ?.querySelector('.tree-row');
          }
          break;
        default:
          return;
      }
      event.preventDefault();
      target?.focus();
    });
  }

  window.SunsetTreeView = {
    init,
    render,
    refresh,
    getNodes: () => folderNodes,
    reset: () => {
      treeRefreshToken++;
      folderNodes = [];
      expandedPaths = new Set();
    },
    expandPath: (dirPath) => {
      expandedPaths.add(dirPath);
    },
    toggleExpanded: (dirPath) => {
      if (expandedPaths.has(dirPath)) expandedPaths.delete(dirPath);
      else expandedPaths.add(dirPath);
    },
    expandPathTo: (targetPath) => expandPathTo(targetPath),
    findNodeByPath: (targetPath) => findNodeByPath(targetPath),
  };
})();
