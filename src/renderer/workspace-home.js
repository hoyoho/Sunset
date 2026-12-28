window.SunsetWorkspaceHome = (() => {
  function element(tag, className, text) {
    const node = document.createElement(tag);
    node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function action(label, run, style = 'btn') {
    const button = element('button', style, label);
    button.type = 'button';
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        await run();
      } catch (error) {
        window.SunsetShellChrome.showToast(error.message);
      } finally {
        button.disabled = false;
      }
    });
    return button;
  }

  function aiGuide(ready) {
    const guide = element('details', 'home-guide');
    guide.append(element('summary', '', '如何连接 AI 助手？'));
    guide.append(element('p', '', '打开工程后，在「设置 → MCP 服务」查看运行地址。将该地址添加为 AI 客户端的远程 MCP 服务，连接后可让助手列出工程文档。'));
    guide.append(element('p', '', '跨设备连接还需配置访问令牌。使用 OpenCode 的会话归档与压缩恢复功能时，需另行安装 Sunset 插件。'));
    if (ready) guide.append(action('打开 MCP 服务设置', () => window.SunsetMcpModal.open()));
    return guide;
  }

  async function welcome(page, actions) {
    page.classList.add('welcome');
    const brand = element('div', 'home-brand');
    const logo = element('img', 'home-logo');
    logo.src = '../../assets/app-icon.png';
    logo.alt = '';
    brand.append(logo, element('strong', '', 'Sunset'));
    const buttons = element('div', 'home-actions');
    buttons.append(
      action('新建工程', () => actions.init(), 'btn primary'),
      action('打开工程', () => actions.open()),
      action('创建示例工程', () => actions.init(true))
    );
    const recent = element('section', 'home-recent');
    page.append(brand, element('p', 'home-subtitle', '在本地编写工程文档、评审版本，与 AI 共享项目记忆。'),
      buttons, element('p', 'home-note', '新建时会在所选位置初始化 13 个分类。示例工程会使用独立的新目录。'),
      recent, aiGuide(false));
    const roots = await window.sunset?.recentDirectories?.().catch(() => []);
    if (!roots?.length || !page.isConnected) return;
    recent.append(element('div', 'home-label', '最近打开'));
    for (const dir of roots) {
      const row = action('', () => actions.open(dir), 'home-recent-item');
      row.title = dir;
      row.append(element('strong', '', dir.split(/[\\/]/).filter(Boolean).at(-1) || dir),
        element('span', '', dir));
      recent.append(row);
    }
  }

  function render(host, root, nodes, actions) {
    const page = element('section', 'workspace-home');
    host.replaceChildren(page);
    if (!root) return welcome(page, actions);
    const empty = !nodes.length;
    page.append(element('div', 'home-label', root.split(/[\\/]/).filter(Boolean).at(-1) || root));
    const title = empty ? '从空目录开始' : '打开或创建一份文档';
    page.append(element('strong', 'home-heading', title));
    const buttons = element('div', 'home-actions');
    if (empty) {
      page.append(element('p', '', '初始化将创建需求、设计、测试等 13 个分类目录，保留已有文件。'));
      buttons.append(action('初始化当前目录', () => actions.init(), 'btn primary'),
        action('打开其他工程', () => actions.open()));
    } else {
      page.append(element('p', '', '从左侧选择文档，或在分类中创建新文件。按 Ctrl+S 保存，按 Ctrl+/ 切换源码。'));
      const start = nodes.find((node) => node.name === '01_原始需求');
      if (start) buttons.append(action('新建原始需求', () => actions.create(start), 'btn primary'));
      buttons.append(action('查看项目记忆', actions.memory));
    }
    page.append(buttons, aiGuide(true));
  }

  function folder(host, node, caps, create) {
    const canCreate =
      caps?.state?.canCreateDocument && caps?.capabilities?.createFile !== false;
    const page = element('section', 'workspace-home folder-prompt');
    page.append(element('strong', 'home-heading', node.name));
    page.append(element('p', '', node.children?.length ? '从左侧展开目录，选择要查看的文档。' :
      caps?.typeId === 'session-archive' ? '连接 OpenCode 插件后，会话记录会自动出现在这里。' : '此目录还没有文档。'));
    if (canCreate) page.append(action('新增文件', () => create(node), 'btn primary'));
    host.replaceChildren(page);
  }

  return { render, folder };
})();
