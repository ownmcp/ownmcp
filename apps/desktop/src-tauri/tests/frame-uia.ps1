param(
  [Parameter(Mandatory = $true)][int]$Process,
  [Parameter(Mandatory = $true)][string]$Title,
  [string]$Invoke = ''
)

$ErrorActionPreference = 'Stop'
trap {
  [Console]::Error.WriteLine("$($_.Exception.GetType().FullName): $($_.Exception.Message)`n$($_.InvocationInfo.PositionMessage)`n$($_.ScriptStackTrace)")
  exit 1
}
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$Element = [System.Windows.Automation.AutomationElement]
$Type = [System.Windows.Automation.ControlType]
$Scope = [System.Windows.Automation.TreeScope]
$Walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker

function Box($element) {
  $rect = $element.Current.BoundingRectangle
  if ($rect.IsEmpty) { return $null }
  [ordered]@{ x = $rect.X; y = $rect.Y; width = $rect.Width; height = $rect.Height }
}

function Of($type) {
  [System.Windows.Automation.PropertyCondition]::new($Element::ControlTypeProperty, $type)
}

$owned = [System.Windows.Automation.PropertyCondition]::new($Element::ProcessIdProperty, [int]$Process)
$window = $Element::RootElement.FindAll($Scope::Children, $owned) | Where-Object { $_.Current.Name -eq $Title } | Select-Object -First 1
$bar = if ($window) { $window.FindFirst($Scope::Children, (Of $Type::TitleBar)) } else { $null }
$buttons = if ($bar) { @($bar.FindAll($Scope::Children, (Of $Type::Button))) } else { @() }

if ($Invoke -ne '') {
  $button = $buttons | Where-Object { $_.Current.Name -eq $Invoke } | Select-Object -First 1
  if (-not $button) { throw "The title bar of '$Title' has no button named '$Invoke'." }
  $button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
  Write-Output 'invoked'
  exit 0
}

$elements = New-Object System.Collections.Generic.List[string]
$documents = New-Object System.Collections.Generic.List[object]

function Walk($element, $depth) {
  if ($depth -gt 8) { return }
  $child = $Walker.GetFirstChild($element)
  while ($child -and $elements.Count -lt 150) {
    $current = $child.Current
    $elements.Add(('{0}{1} "{2}" class={3} id={4} rect={5}' -f ('  ' * $depth), $current.ControlType.ProgrammaticName, $current.Name, $current.ClassName, $current.AutomationId, $current.BoundingRectangle))
    if ($current.ControlType -eq $Type::Document) {
      $box = Box $child
      if ($box) { $documents.Add($box) }
    } else {
      Walk $child ($depth + 1)
    }
    $child = $Walker.GetNextSibling($child)
  }
}

if ($window) { Walk $window 0 }

$report = [ordered]@{
  window = if ($window) { Box $window } else { $null }
  bar = if ($bar) { Box $bar } else { $null }
  buttons = @($buttons | ForEach-Object {
      [ordered]@{
        name = $_.Current.Name
        id = $_.Current.AutomationId
        enabled = $_.Current.IsEnabled
        patterns = @($_.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName })
        rect = Box $_
      }
    })
  documents = @($documents)
  elements = @($elements)
}
ConvertTo-Json -InputObject $report -Depth 6 -Compress
