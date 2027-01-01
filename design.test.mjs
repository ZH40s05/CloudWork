import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,readFileSync} from 'node:fs'
import {tokens, themes, resource, androidPalette} from './design/palette.mjs'

const read=path=>readFileSync(new URL(path,import.meta.url),'utf8').replaceAll('\r\n','\n')
const {server,client,shared}=tokens
const admin=read('server/index.html'),login=read('server/login.html')
const shell=read('apps/windows-server/flutter/lib/main.dart')
const panel=read('clients/flutter/lib/main.dart')

function cssRule(html,selector){
  const styles=html.split('<style>')[1].split('</style>')[0]
  const rules=[...styles.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(m=>m[1].trim()===selector)
  assert.equal(rules.length,1,`Expected one base rule for ${selector}`)
  return Object.fromEntries(rules[0][2].split(';').filter(Boolean).map(pair=>pair.trim().split(/\s*:\s*/)))
}

test('两种角色：同角色的日夜色表完整，正文与底面保持足够对比',()=>{
  function luminance(hex){
    const rgb=hex.slice(1).match(/../g).map(pair=>parseInt(pair,16)/255)
    const [r,g,b]=rgb.map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4)
    return 0.2126*r+0.7152*g+0.0722*b
  }
  for(const role of [server,client]){
    assert.deepEqual(Object.keys(role.light).sort(),Object.keys(role.dark).sort())
    for(const theme of themes){
      const colors=role[theme]
      for(const hex of Object.values(colors))assert.match(hex,/^#[a-f0-9]{6}$/)
      for(const surface of [colors.bg,colors.sub]){
        const [a,b]=[luminance(colors.text),luminance(surface)].sort((x,y)=>x-y)
        assert.ok((b+0.05)/(a+0.05)>=4.5,`${theme}: ${colors.text} on ${surface}`)
      }
    }
  }
})

test('服务端：管理与登录共用两套主题、品牌、操作尺寸和减弱动画',()=>{
  const brand=html=>html.match(/<div class="brand">(.*?)<\/svg>/s)?.[1]
  assert.ok(brand(admin));assert.equal(brand(admin),brand(login))
  for(const [name,html] of [['index',admin],['login',login]]){
    for(const theme of themes){
      const vars=cssRule(html,theme==='dark'?':root[data-theme=dark]':':root')
      assert.equal(vars['color-scheme'],theme)
      for(const [key,value] of Object.entries(server[theme])){
        const hex=vars['--'+key]?.toLowerCase().replace(/^#(.)(.)(.)$/,'#$1$1$2$2$3$3')
        assert.equal(hex,value,`${name} · ${theme} · --${key}`)
      }
      // The dark selector inherits --ease from :root unless it overrides it.
      assert.equal(vars['--ease']??cssRule(html,':root')['--ease'],server.web.easing)
    }
    const button=cssRule(html,'button,a')
    assert.equal(button['border-radius'],shared.controlRadius+'px')
    assert.equal(button['min-height'],server.web.buttonHeight+'px')
    assert.match(html,/@media\s*\(prefers-reduced-motion:\s*reduce\)[^}]+animation:none!important/)
    assert.match(html,/:focus-visible\{[^}]*outline:2px/)
  }
  assert.ok(admin.includes(`--rail:${server.web.railWidth}px`))
  assert.ok(admin.includes(`@media(max-width:${server.web.drawerAt}px)`))
  assert.ok(admin.includes(`animation:enter ${String(shared.pageEnterMs/1000).slice(1)}s var(--ease)`))
})

// Compare the two explicit branches of each ColorScheme field, not a bag of hex values.
function flutterPair(source,field){
  const scheme=source.split('ColorScheme.fromSeed(')[1].split('return ThemeData(')[0]
  const values=scheme.match(new RegExp(`\\b${field}:\\s*dark\\s*\\?([^:]+):([^,]+),`))
  assert.ok(values,`Missing dark/light branches for ${field}`)
  const hex=s=>s.trim()==='Colors.white'?'#ffffff':'#'+s.match(/Color\(0xff([a-f0-9]{6})\)/i)?.[1]
  return {light:hex(values[2]),dark:hex(values[1])}
}

test('Flutter：服务端外框继承管理色，桌面客户端遵循客户端色，不混用两类主题',()=>{
  for(const [role,source] of [['server',shell],['client',panel]]){
    const fields={primary:'blue',onSurface:'text',surface:'bg',outlineVariant:'line'}
    if(role==='server')fields.primaryContainer='soft'
    else Object.assign(fields,{surfaceContainer:'sub',onSurfaceVariant:'muted'})
    for(const [field,key] of Object.entries(fields)){
      const actual=flutterPair(source,field)
      for(const theme of themes)assert.equal(actual[theme],tokens[role][theme][key],`${role} · ${theme} · ${field}`)
    }
    const theme=source.slice(0,source.indexOf('Widget build('))
    assert.ok(theme.includes(`BorderRadius.circular(${shared.controlRadius})`))
    assert.ok(theme.includes(`minimumSize: const Size(0, ${shared.desktopButtonHeight})`))
    assert.ok(theme.includes(`waitDuration: Duration(milliseconds: ${shared.tooltipDelayMs})`))
    const motion=role==='server'?read('apps/windows-server/flutter/lib/shell.dart'):source
    assert.ok(motion.includes(`motion(context, ${shared.pageEnterMs})`))
    assert.match(motion,/MediaQuery.disableAnimationsOf\(\w+\)\s*\? Duration.zero/)
  }
})

test('桌面：Windows 服务端单行窗控，桌面客户端共享同一主面板',()=>{
  const native=read('apps/windows-server/ServerApp.cs'),bar=read('apps/windows-server/flutter/lib/shell.dart')
  assert.ok(shell.includes(`toolbarHeight = ${server.windows.headerHeight}.0`))
  assert.ok(native.includes(`HeaderHeight=${server.windows.headerHeight}`))
  assert.ok(native.includes(`CompactWidth=${server.windows.compactAt}`))
  assert.ok(bar.includes(`width < ${server.windows.compactAt}`))
  const builds=existsSync(new URL('deploy/build-portable.py',import.meta.url))
    ?['windows_ui.py','linux_ui.py','macos_ui.py']:['windows_ui.py']
  for(const build of builds){
    const recipe=read('deploy/'+build)
    assert.match(recipe,/clients\/flutter/);assert.match(recipe,/lib\/main\.dart/)
  }
  const payload=read('deploy/server_payload.py')
  for(const file of ['server/index.html','server/login.html'])assert.ok(payload.includes(file))
  for(const build of ['build-server.py','build-windows-server.py']){
    assert.match(read('deploy/'+build),/from server_payload import MODULES/)
  }
})

test('Android：日间与夜间设计资源与客户端基线同步',()=>{
  for(const theme of themes)assert.equal(read(resource(theme)),androidPalette(theme),'Run npm run design:sync')
})

// The stable distribution includes the theme adapter, not the experimental mobile app.
if(existsSync(new URL('clients/android/AndroidManifest.xml',import.meta.url)))test('开发版：Android 页面不绕过主题，触控尺寸不缩水',()=>{
  const activity=read('clients/android/src/io/cloudwork/client/MainActivity.java')
  assert.doesNotMatch(activity,/0x[0-9a-f]{8}|Color\.(?:rgb|parseColor)/i)
  for(const role of ['blue','bg','sub','text','muted','accent','stop'])assert.ok(activity.includes('R.color.cw_'+role))
  const heights=[...activity.matchAll(/setMinHeight\(dp\((\d+)\)\)/g)]
  assert.ok(heights.length>=2&&heights.every(m=>Number(m[1])>=client.touch.minTarget))
  assert.ok(activity.includes(`setCornerRadius(dp(${client.touch.cardRadius}))`))
  assert.ok(activity.includes(`setTextSize(${client.touch.bodySp})`))
  assert.match(read('clients/android/res/values/styles.xml'),/name="Panel" parent="PanelBase"/)
  assert.ok(read('clients/android/res/drawable/cloud.xml').includes('@color/cw_blue'))
})
