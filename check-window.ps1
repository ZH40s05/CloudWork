$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms
$form=New-Object System.Windows.Forms.Form
$form.Text='CloudWork - desktop check'
$form.Width=410; $form.Height=130
$field=New-Object System.Windows.Forms.TextBox
$field.AccessibleName='CloudWorkProbe'
$field.Dock='Top'
$form.Controls.Add($field)
$timer=New-Object System.Windows.Forms.Timer
$timer.Interval=45000
$timer.Add_Tick({$form.Close()})
$field.Add_TextChanged({ if($field.Text -match '^CW-[a-f0-9]{20}$'){[Console]::WriteLine('VALUE '+$field.Text)} })
$form.Add_Shown({[Console]::WriteLine('READY '+$form.Handle.ToInt64()); $timer.Start()})
try {[void]$form.ShowDialog()} finally {$timer.Dispose(); $form.Dispose()}
