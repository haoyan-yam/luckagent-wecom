import { useCallback, useEffect, useState } from 'react';
import { Button, Card, Popconfirm, Space, Table, Tag, Tooltip, Typography, message } from 'antd';
import { PlusOutlined, ThunderboltOutlined, WechatWorkOutlined } from '@ant-design/icons';
import { api } from '../api/client';
import { usePoll } from '../hooks/usePoll';
import type { Overview, BotOverview, BotPlatform, WecomCliStatus } from '../api/types';
import { RunStatusTag } from '../components/StatusTag';
import BotFormDrawer from './BotFormDrawer';
import FeishuWizard from './FeishuWizard';

export default function BotsPage({ onChanged }: { onChanged: () => void }) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [createPlatform, setCreatePlatform] = useState<BotPlatform>('feishu');
  const [wizardOpen, setWizardOpen] = useState(false);
  const [testingName, setTestingName] = useState<string | null>(null);

  // Overview merges bots.json entries with the running registry, so bots whose
  // startup failed (bad credentials etc.) still show up here — with a red tag.
  const { data, refresh } = usePoll<Overview>(() => api.get('/admin/api/overview'), 10000);
  const bots = data?.bots || [];

  // wecom-cli（企业微信文档/日程等能力）状态：每次要起子进程，所以不轮询，
  // 只在进入页面、bot 数变化和授权后刷新。
  const [cliStatus, setCliStatus] = useState<WecomCliStatus | null>(null);
  const [authorizing, setAuthorizing] = useState<string | null>(null);
  const wecomCount = bots.filter((b) => b.platform === 'wecom').length;
  const loadCliStatus = useCallback(() => {
    api.get<WecomCliStatus>('/admin/api/wecom/cli-status').then(setCliStatus).catch(() => setCliStatus(null));
  }, []);
  useEffect(() => {
    if (wecomCount) loadCliStatus();
  }, [wecomCount, loadCliStatus]);

  const authorizeCli = useCallback(async (name: string) => {
    setAuthorizing(name);
    try {
      const r = await api.post<{ ok: boolean; msg: string }>('/admin/api/wecom/cli-auth', { botName: name });
      if (r.ok) message.success(`「${name}」文档能力授权成功`);
      else message.error(`「${name}」授权失败：${r.msg}`);
    } catch (err: any) {
      message.error(err?.message || '授权失败');
    } finally {
      setAuthorizing(null);
      loadCliStatus();
    }
  }, [loadCliStatus]);

  const renderCli = (b: BotOverview) => {
    if (b.platform !== 'wecom') return <Typography.Text type="secondary">—</Typography.Text>;
    if (!cliStatus) return <Typography.Text type="secondary">…</Typography.Text>;
    if (!cliStatus.installed) {
      return (
        <Tooltip title="服务器上执行 npm i -g @wecom/cli，再 luckagent update 同步技能">
          <Tag>wecom-cli 未安装</Tag>
        </Tooltip>
      );
    }
    const ok = cliStatus.bots[b.name] === 'authorized';
    return (
      <Space size={4}>
        {ok ? <Tag color="green">已授权</Tag> : <Tag color="red">未授权</Tag>}
        <Button size="small" type="link" loading={authorizing === b.name} onClick={() => authorizeCli(b.name)}>
          {ok ? '重新授权' : '授权'}
        </Button>
      </Space>
    );
  };

  const testConnection = useCallback(async (name: string, platform: BotPlatform) => {
    setTestingName(name);
    try {
      if (platform === 'wecom') {
        const r = await api.post<{ ok: boolean; msg: string }>('/admin/api/wecom/test-connection', { botName: name });
        if (r.ok) message.success(`「${name}」${r.msg} ✓`);
        else message.error(`「${name}」验证失败：${r.msg}`);
        return;
      }
      const r = await api.post<{ ok: boolean; msg: string; feishuCode: number | null }>(
        '/admin/api/feishu/test-connection',
        { botName: name },
      );
      if (r.ok) message.success(`「${name}」凭证有效 ✓`);
      else message.error(`「${name}」验证失败：${r.msg}（code ${r.feishuCode ?? 'n/a'}）`);
    } catch (err: any) {
      message.error(err?.message || '测试失败');
    } finally {
      setTestingName(null);
    }
  }, []);

  const removeBot = useCallback(
    async (name: string) => {
      try {
        await api.del(`/api/bots/${encodeURIComponent(name)}`);
        message.success(`已删除「${name}」，重启桥接后生效`);
        onChanged();
        void refresh();
      } catch (err: any) {
        message.error(err?.message || '删除失败');
      }
    },
    [onChanged, refresh],
  );

  const columns = [
    { title: '名称', dataIndex: 'name', key: 'name', render: (v: string) => <strong>{v}</strong> },
    {
      title: '平台',
      key: 'platform',
      render: (_: unknown, b: BotOverview) =>
        b.platform === 'wecom' ? <Tag color="blue">企业微信</Tag> : <Tag color="geekblue">飞书</Tag>,
    },
    {
      title: '状态',
      key: 'status',
      render: (_: unknown, b: BotOverview) => (
        <Space size={4}>
          <RunStatusTag running={b.running} />
          {b.platform === 'wecom' && b.running && b.connected === false && <Tag color="orange">长连接断开</Tag>}
        </Space>
      ),
    },
    {
      title: (
        <Tooltip title="企业微信 bot 用官方 wecom-cli 读写企业微信文档、表格、日程、会议、待办；凭证用 bot 自己的 BotID / Secret，不影响长连接">
          文档能力
        </Tooltip>
      ),
      key: 'wecomCli',
      render: (_: unknown, b: BotOverview) => renderCli(b),
    },
    { title: '模型连接', key: 'connection', render: (_: unknown, b: BotOverview) => <Space direction="vertical" size={0}><span>{b.connectionName || '兼容旧配置'}</span><Tag>{b.engine || 'claude'}</Tag></Space> },
    {
      title: '模型',
      key: 'model',
      render: (_: unknown, b: BotOverview) =>
        !b.running ? (
          <Typography.Text type="secondary">—</Typography.Text>
        ) : b.model ? (
          <Typography.Text style={{ fontSize: 12 }}>{b.model}</Typography.Text>
        ) : (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            跟随订阅
          </Typography.Text>
        ),
    },
    {
      title: '今日任务',
      key: 'today',
      render: (_: unknown, b: BotOverview) => `${b.today.tasks}${b.today.failed ? `（${b.today.failed} 失败）` : ''}`,
    },
    {
      title: '工作目录',
      dataIndex: 'workDir',
      key: 'wd',
      render: (v?: string | null) => (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {v || '—'}
        </Typography.Text>
      ),
    },
    {
      title: '操作',
      key: 'actions',
      render: (_: unknown, b: BotOverview) => (
        <Space>
          <Button
            size="small"
            onClick={() => {
              setEditing(b.name);
              setDrawerOpen(true);
            }}
          >
            编辑
          </Button>
          <Button size="small" loading={testingName === b.name} onClick={() => testConnection(b.name, b.platform ?? 'feishu')}>
            测试连接
          </Button>
          <Popconfirm
            title={`确认删除「${b.name}」？`}
            description="仅从 bots.json 移除配置；工作目录与历史数据不会被删除。"
            onConfirm={() => removeBot(b.name)}
            okText="删除"
            okButtonProps={{ danger: true }}
            cancelText="取消"
          >
            <Button size="small" danger>
              删除
            </Button>
          </Popconfirm>
        </Space>
      ),
    },
  ];

  return (
    <Card
      title="机器人列表"
      extra={
        <Space>
          <Button icon={<ThunderboltOutlined />} onClick={() => setWizardOpen(true)}>
            飞书接入向导
          </Button>
          <Button
            icon={<WechatWorkOutlined />}
            onClick={() => {
              setEditing(null);
              setCreatePlatform('wecom');
              setDrawerOpen(true);
            }}
          >
            新建企业微信机器人
          </Button>
          <Button
            type="primary"
            icon={<PlusOutlined />}
            onClick={() => {
              setEditing(null);
              setCreatePlatform('feishu');
              setDrawerOpen(true);
            }}
          >
            新建机器人
          </Button>
        </Space>
      }
    >
      <Table
        rowKey="name"
        dataSource={bots}
        columns={columns}
        pagination={false}
        locale={{ emptyText: '还没有机器人 —— 点右上角「飞书接入向导」或「新建企业微信机器人」创建第一个' }}
      />
      <Typography.Paragraph type="secondary" style={{ marginTop: 16 }}>
        提示：新增 / 修改 / 删除机器人都写入 <Typography.Text code>bots.json</Typography.Text>
        ，需要重启桥接进程才会生效（顶栏「重启桥接」按钮）。凭证保存后以掩码显示，编辑时留空即保持不变。
      </Typography.Paragraph>

      <BotFormDrawer
        open={drawerOpen}
        editing={editing}
        createPlatform={createPlatform}
        onClose={() => setDrawerOpen(false)}
        onSaved={() => {
          onChanged();
          void refresh();
        }}
      />
      <FeishuWizard
        open={wizardOpen}
        onClose={() => setWizardOpen(false)}
        onCreated={() => {
          onChanged();
          void refresh();
        }}
      />
    </Card>
  );
}
