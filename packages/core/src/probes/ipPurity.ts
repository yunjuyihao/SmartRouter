import { isIPv4 } from 'node:net';

export interface IpPurity {
  ip: string;
  /** Net.Coffee trust_score，0–100，越高越"干净"；缺失为 null */
  score: number | null;
  location: string;
  /** 评分针对的是整个网段而非单个 IP */
  subnetScore: boolean;
  /** 多个地理库对国家判断不一致 */
  geoConflict: boolean;
}

const COUNTRIES: Record<string, string> = {
  Japan: '日本',
  'United States': '美国',
  'Hong Kong': '香港',
  Singapore: '新加坡',
  Germany: '德国',
  'United Kingdom': '英国',
  'South Korea': '韩国',
  Taiwan: '台湾',
  France: '法国',
  Netherlands: '荷兰',
  Canada: '加拿大',
  Australia: '澳大利亚',
};
const CITIES: Record<string, string> = { Tokyo: '东京', 'New York': '纽约', 'Los Angeles': '洛杉矶', Singapore: '新加坡', Osaka: '大阪', Seoul: '首尔' };

export function isPublicIPv4(ip: string): boolean {
  if (!isIPv4(ip)) return false;
  const [a, b] = ip.split('.').map(Number) as [number, number];
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 192 && b === 168) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 169 && b === 254) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  return true;
}

type Json = Record<string, unknown>;
const text = (item: Json, key: string) => (typeof item[key] === 'string' ? (item[key] as string) : '');

/** 多源汇总：先取国家多数，再取该国城市多数；注册地不作为物理位置。逻辑沿用原项目。 */
export function parsePurity(ip: string, data: Json): IpPurity {
  let country = text(data, 'country');
  let city = text(data, 'city');
  let conflict = false;
  const sources = Array.isArray(data.geo_sources) ? (data.geo_sources as Json[]).filter((x) => x && text(x, 'country_code')) : [];
  if (sources.length) {
    const groups = new Map<string, Json[]>();
    for (const source of sources) {
      const code = text(source, 'country_code').toLowerCase();
      groups.set(code, [...(groups.get(code) ?? []), source]);
    }
    const ranked = [...groups.values()].sort((a, b) => b.length - a.length);
    conflict = ranked.length > 1;
    if (ranked.length === 1 || ranked[0]!.length > ranked[1]!.length) {
      const chosen = ranked[0]!;
      country = text(chosen[0]!, 'country');
      const cities = new Map<string, number>();
      for (const name of chosen.map((x) => text(x, 'city')).filter(Boolean)) cities.set(name, (cities.get(name) ?? 0) + 1);
      city = [...cities.entries()].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)[0]?.[0] ?? text(chosen[0]!, 'region');
    } else {
      country = '定位待确认';
      city = '';
    }
  }
  const raw = data.trust_score;
  const score = typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 100 ? raw : null;
  const cidr = text(data, 'cidr');
  return {
    ip,
    score,
    location: [COUNTRIES[country] ?? country, CITIES[city] ?? city].filter(Boolean).join(' · '),
    subnetScore: cidr.includes('/') && !cidr.endsWith('/32'),
    geoConflict: conflict,
  };
}

/** 从本机查询（不经过服务器），只发送 IP 本身。 */
export async function lookupPurity(ip: string, timeoutMs = 20_000): Promise<IpPurity> {
  if (!isPublicIPv4(ip)) throw new Error('仅支持查询公网 IPv4');
  const response = await fetch('https://ip.net.coffee/api/ip/lookup/' + encodeURIComponent(ip), {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`IP 纯净度服务返回 ${response.status}`);
  return parsePurity(ip, (await response.json()) as Json);
}
