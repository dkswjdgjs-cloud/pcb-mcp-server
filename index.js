#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const envPath = path.join(__dirname, '.env.local');
const envContent = fs.readFileSync(envPath, 'utf8');
envContent.split('\n').forEach(line => {
  const [key, ...vals] = line.split('=');
  if (key && vals.length) process.env[key.trim()] = vals.join('=').trim();
});
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { createClient } = require('@supabase/supabase-js');
const { z } = require('zod');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
const server = new McpServer({ name: 'pcb-manager', version: '1.0.0' });

// 툴 1: PCB 목록 조회
server.tool('list_pcb',
  'PCB 목록을 조회합니다. 필터 조건을 지정할 수 있습니다.',
  {
    vendor: z.string().optional().describe('업체명 필터'),
    layer: z.string().optional().describe('적층 필터 (예: 4L, 8L)'),
    hdi: z.string().optional().describe('HDI 필터 (예: A Type)'),
    approval_type: z.string().optional().describe('승인유형 필터 (신규/재승인/대체승인/복수승인)'),
    limit: z.number().optional().describe('최대 조회 수 (기본 50)'),
  },
  async ({ vendor, layer, hdi, approval_type, limit }) => {
    let query = supabase.from('pcb_models').select('*').order('created_at', { ascending: false }).limit(limit || 50);
    if (vendor) query = query.ilike('vendor_name', '%' + vendor + '%');
    if (layer) query = query.eq('layer_count', layer);
    if (hdi) query = query.eq('hdi', hdi);
    if (approval_type) query = query.eq('approval_type', approval_type);
    const { data, error } = await query;
    if (error) return { content: [{ type: 'text', text: '오류: ' + error.message }] };
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  }
);

// 툴 2: SAP 코드로 PCB 검색
server.tool('search_pcb',
  'SAP 코드 또는 모델명으로 PCB를 검색합니다.',
  {
    keyword: z.string().describe('검색어 (SAP 코드 또는 모델명)'),
  },
  async ({ keyword }) => {
    const { data, error } = await supabase.from('pcb_models').select('*')
      .or('sap_code.ilike.%' + keyword + '%,name.ilike.%' + keyword + '%')
      .order('created_at', { ascending: false });
    if (error) return { content: [{ type: 'text', text: '오류: ' + error.message }] };
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  }
);

// 툴 3: PCB 버전 히스토리 조회
server.tool('get_pcb_history',
  'SAP 코드로 PCB의 전체 버전 히스토리(조상+자손 포함)를 조회합니다.',
  {
    sap_code: z.string().describe('SAP 코드'),
  },
  async ({ sap_code }) => {
    const { data: found } = await supabase.from('pcb_models').select('*').ilike('sap_code', '%' + sap_code + '%');
    if (!found || found.length === 0) return { content: [{ type: 'text', text: '해당 PCB를 찾을 수 없습니다.' }] };

    const allIds = new Set();
    const allPcbs = [];

    const addPcb = (p) => { if (!allIds.has(p.id)) { allIds.add(p.id); allPcbs.push(p); } };

    const fetchDescendants = async (id) => {
      const { data: children } = await supabase.from('pcb_models').select('*').eq('parent_id', id);
      for (const child of (children || [])) { addPcb(child); await fetchDescendants(child.id); }
    };

    const fetchAncestors = async (parentId) => {
      if (!parentId) return;
      const { data: parent } = await supabase.from('pcb_models').select('*').eq('id', parentId).single();
      if (parent) { addPcb(parent); await fetchAncestors(parent.parent_id); }
    };

    for (const p of found) {
      addPcb(p);
      await fetchAncestors(p.parent_id);
      await fetchDescendants(p.id);
    }

    const sorted = allPcbs.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
    return { content: [{ type: 'text', text: JSON.stringify(sorted, null, 2) }] };
  }
);

// 툴 4: PCB 통계
server.tool('get_stats',
  'PCB 데이터 통계를 조회합니다. (업체별, 적층별, 승인유형별 현황)',
  {},
  async () => {
    const { data, error } = await supabase.from('pcb_models').select('*');
    if (error) return { content: [{ type: 'text', text: '오류: ' + error.message }] };

    const total = data.length;
    const byVendor = data.reduce((acc, p) => { acc[p.vendor_name || '미입력'] = (acc[p.vendor_name || '미입력'] || 0) + 1; return acc; }, {});
    const byLayer = data.reduce((acc, p) => { acc[p.layer_count || '미입력'] = (acc[p.layer_count || '미입력'] || 0) + 1; return acc; }, {});
    const byType = data.reduce((acc, p) => { acc[p.approval_type || '신규'] = (acc[p.approval_type || '신규'] || 0) + 1; return acc; }, {});
    const avgPrice = (data.filter(p => p.unit_price).reduce((s, p) => s + p.unit_price, 0) / data.filter(p => p.unit_price).length).toFixed(2);

    const stats = { total, avgPrice: '$' + avgPrice, byVendor, byLayer, byApprovalType: byType };
    return { content: [{ type: 'text', text: JSON.stringify(stats, null, 2) }] };
  }
);

// 툴 5: PCB 등록
server.tool('add_pcb',
  '새 PCB를 등록합니다.',
  {
    sap_code: z.string().describe('SAP 코드'),
    name: z.string().describe('모델명'),
    version: z.string().describe('버전'),
    vendor_name: z.string().optional().describe('업체명'),
    layer_count: z.string().optional().describe('적층'),
    hdi: z.string().optional().describe('HDI'),
    thickness: z.string().optional().describe('두께(mm)'),
    size: z.string().optional().describe('사이즈'),
    surface_treatment: z.string().optional().describe('표면처리'),
    unit_price: z.number().optional().describe('단가($)'),
    approval_type: z.string().optional().describe('승인유형'),
    approval_date: z.string().optional().describe('승인일 (YYYY-MM-DD)'),
    approval_no: z.string().optional().describe('승인 No'),
    change_log: z.string().optional().describe('변경 내역'),
    parent_id: z.number().optional().describe('부모 PCB ID'),
  },
  async (pcb) => {
    const { data, error } = await supabase.from('pcb_models').insert([pcb]).select().single();
    if (error) return { content: [{ type: 'text', text: '등록 오류: ' + error.message }] };
    return { content: [{ type: 'text', text: '✅ PCB 등록 완료!\n' + JSON.stringify(data, null, 2) }] };
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('PCB Manager MCP 서버 실행 중...');
}

main().catch(console.error);
