#!/usr/bin/env node
/*
 * [custom] NAIS3 MCP 다리 — Claude 데스크톱 앱이 띄우는 stdio MCP 서버.
 * NAIS3.exe를 Node로 돌려(ELECTRON_RUN_AS_NODE=1) 이 파일을 실행한다.
 *
 *   "nais3": {
 *     "command": "C:\\...\\NAIS3.exe",
 *     "args": ["C:\\...\\resources\\app.asar.unpacked\\resources\\nais3-mcp-bridge.cjs", "<custom-mcp.json 경로>"],
 *     "env": { "ELECTRON_RUN_AS_NODE": "1" }
 *   }
 *
 * 켜져 있는 NAIS3가 custom-mcp.json에 적어 둔 포트·토큰으로 127.0.0.1에 요청을 넘긴다.
 * 도구 목록도 그 파일에서 읽어, NAIS3가 꺼져 있어도 목록은 보이고 부르면 "꺼져 있음"을 알린다.
 * Node 기본 모듈만 쓴다.
 */
/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
'use strict'
const { readFileSync } = require('fs')
const { join } = require('path')
const http = require('http')

const infoPath =
  process.argv[2] ||
  join(process.env.APPDATA || join(require('os').homedir(), '.config'), 'NAIS3', 'custom-mcp.json')

function readInfo() {
  try {
    return JSON.parse(readFileSync(infoPath, 'utf8'))
  } catch {
    return null
  }
}

function write(message) {
  process.stdout.write(JSON.stringify(message) + '\n')
}

const OFF =
  'NAIS3가 꺼져 있거나 MCP를 아직 연 적이 없습니다. NAIS3 커스텀판(1.0.33011 이상)을 켠 뒤 다시 시도하세요.'

function call(name, args) {
  return new Promise((resolve) => {
    const info = readInfo()
    if (!info || !info.port || !info.token)
      return resolve({ content: [{ type: 'text', text: OFF }], isError: true })
    const body = Buffer.from(JSON.stringify({ name, arguments: args || {} }))
    const req = http.request(
      {
        host: '127.0.0.1',
        port: info.port,
        path: '/call',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': body.length,
          Authorization: 'Bearer ' + info.token
        },
        // 모아보기·생성 같은 긴 일 — 10분
        timeout: 10 * 60 * 1000
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            if (res.statusCode !== 200)
              return resolve({
                content: [
                  { type: 'text', text: 'NAIS3 응답 오류: ' + (parsed.error || res.statusCode) }
                ],
                isError: true
              })
            resolve(parsed)
          } catch {
            resolve({
              content: [{ type: 'text', text: 'NAIS3 응답을 읽을 수 없습니다' }],
              isError: true
            })
          }
        })
      }
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', () => resolve({ content: [{ type: 'text', text: OFF }], isError: true }))
    req.end(body)
  })
}

async function handle(msg) {
  const { id, method, params } = msg
  const reply = (result) => id !== undefined && write({ jsonrpc: '2.0', id, result })
  const error = (code, message) =>
    id !== undefined && write({ jsonrpc: '2.0', id, error: { code, message } })
  switch (method) {
    case 'initialize': {
      const info = readInfo()
      return reply({
        protocolVersion: (params && params.protocolVersion) || '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'nais3', version: (info && info.version) || '0' },
        instructions:
          '관리자 PC의 NAIS3 커스텀판. 읽기(목록·씬·그림·모아보기)는 자유롭게, 생성(nais_generate, nais_import_scenes generate)은 Anlas를 쓰니 요청받은 씬만. 검열(autoCensor)·씬 치우기는 관리자가 시켰을 때만.'
      })
    }
    case 'ping':
      return reply({})
    case 'tools/list': {
      const info = readInfo()
      return reply({ tools: (info && info.tools) || [] })
    }
    case 'tools/call':
      return reply(await call(params && params.name, params && params.arguments))
    default:
      if (typeof method === 'string' && method.startsWith('notifications/')) return
      return error(-32601, 'Method not found: ' + method)
  }
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let n
  while ((n = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, n).trim()
    buffer = buffer.slice(n + 1)
    if (!line) continue
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      continue
    }
    if (Array.isArray(msg)) msg.forEach((m) => void handle(m))
    else void handle(msg)
  }
})
process.stdin.on('end', () => process.exit(0))
