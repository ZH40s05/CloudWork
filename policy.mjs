export const allowed=new Set(['list_apps','list_windows','get_window_state','run_steps'])

const steps=new Set(['click','double_click','right_click','set_value','type_text','press_key',
  'hotkey','scroll','drag','move_cursor','get_window_state','zoom'])

export function validate({name,arguments:args}) {
  if(!allowed.has(name) || !args || JSON.stringify(args).length>8192) return false
  if(name!=='run_steps') return true
  return Array.isArray(args.steps) && args.steps.length>0 && args.steps.length<=64 &&
    args.steps.every(s=>s && steps.has(s.tool))
}
