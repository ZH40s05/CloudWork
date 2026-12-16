export const allowed=new Set(['list_apps','list_windows','get_window_state','run_steps'])
export const channel=name=>name==='project_task'?'tasks':'cua'

const steps=new Set(['click','double_click','right_click','set_value','type_text','press_key',
  'hotkey','scroll','drag','move_cursor','get_window_state','zoom'])

export function validate({name,arguments:args}) {
  if(!args || typeof args!=='object' || Array.isArray(args) || JSON.stringify(args).length>8192) return false
  if(name==='project_task') return Object.keys(args).length===1 && typeof args.task==='string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(args.task)
  if(!allowed.has(name)) return false
  if(name!=='run_steps') return true
  return Array.isArray(args.steps) && args.steps.length>0 && args.steps.length<=64 &&
    args.steps.every(s=>s && steps.has(s.tool))
}
