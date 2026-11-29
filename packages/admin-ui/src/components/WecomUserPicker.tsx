import { useEffect, useMemo, useRef, useState } from 'react';
import { Select, Spin } from 'antd';
import { api } from '../api/client';
import type { WecomContact, WecomKnownChat } from '../api/types';

/**
 * 企业微信 userid 多选器：输入姓名 / 拼音 / 英文名搜通讯录（经该 bot 的
 * wecom-cli），也列出 bot 收到过消息的人，也允许直接粘贴 userid。
 * 受控组件——value 为 userid 数组（antd Form.Item 直接托管）。
 * botName 为空（新建、bot 尚未运行）时退化为纯手填。
 */
export default function WecomUserPicker({
  botName,
  value,
  onChange,
  placeholder,
}: {
  botName: string | null;
  value?: string[];
  onChange?: (v: string[]) => void;
  placeholder?: string;
}) {
  const [results, setResults] = useState<WecomContact[]>([]);
  const [recent, setRecent] = useState<string[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState('');
  // userid → 显示名（跨搜索保留，用于 tag 展示）
  const [names, setNames] = useState<Record<string, string>>({});
  const seq = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>>();

  useEffect(() => {
    setResults([]);
    setRecent([]);
    if (!botName) return;
    api
      .get<{ chats: WecomKnownChat[] }>(`/admin/api/wecom/chats?bot=${encodeURIComponent(botName)}`)
      .then((r) => {
        const ids = new Set<string>();
        for (const c of r.chats) {
          if (c.chatType !== 'group') ids.add(c.chatId);
          if (c.lastUserId) ids.add(c.lastUserId);
        }
        setRecent([...ids]);
      })
      .catch(() => setRecent([]));
  }, [botName]);

  const onSearch = (q: string) => {
    clearTimeout(timer.current);
    const kw = q.trim();
    if (!botName || kw.length < 1) {
      setResults([]);
      return;
    }
    timer.current = setTimeout(() => {
      const my = ++seq.current;
      setSearching(true);
      setSearchError('');
      api
        .get<{ users: WecomContact[] }>(`/admin/api/wecom/contacts?bot=${encodeURIComponent(botName)}&q=${encodeURIComponent(kw)}`)
        .then((r) => {
          if (my !== seq.current) return;
          setResults(r.users);
          setNames((prev) => ({ ...prev, ...Object.fromEntries(r.users.map((u) => [u.userid, u.name])) }));
        })
        .catch((e: Error) => {
          if (my === seq.current) setSearchError(e.message);
        })
        .finally(() => {
          if (my === seq.current) setSearching(false);
        });
    }, 400);
  };

  const options = useMemo(() => {
    const seen = new Set<string>();
    const out: Array<{ value: string; label: string }> = [];
    for (const u of results) {
      if (seen.has(u.userid)) continue;
      seen.add(u.userid);
      const dept = u.departments?.[0] ? ` · ${u.departments[0]}` : '';
      out.push({ value: u.userid, label: `${u.name}${dept}（${u.userid}）` });
    }
    for (const id of recent) {
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ value: id, label: `${names[id] ? `${names[id]}（${id}）` : id} · 和 bot 聊过` });
    }
    return out;
  }, [results, recent, names]);

  return (
    <Select
      mode="tags"
      value={value}
      onChange={onChange}
      tokenSeparators={[',', ' ']}
      showSearch
      filterOption={false}
      onSearch={onSearch}
      options={options}
      labelRender={(p) => (names[String(p.value)] ? `${names[String(p.value)]}（${p.value}）` : String(p.value))}
      notFoundContent={searching ? <Spin size="small" /> : searchError ? `通讯录搜索失败：${searchError}` : null}
      placeholder={placeholder ?? (botName ? '输入姓名 / 拼音搜通讯录，或直接粘贴 userid' : '填 userid（bot 运行后可按姓名搜）')}
    />
  );
}
