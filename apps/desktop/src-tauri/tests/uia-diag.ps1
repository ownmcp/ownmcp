param([int]$Process)
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
"PS $($PSVersionTable.PSVersion) CLR $([Environment]::Version)"
$A = [System.Windows.Automation.AutomationElement]
foreach ($name in 'RawViewWalker', 'ControlViewWalker') {
  $walker = [System.Windows.Automation.TreeWalker]::$name
  "== $name"
  $top = $walker.GetFirstChild($A::RootElement)
  while ($top) {
    if ($top.Current.ProcessId -eq $Process) {
      "TOP '$($top.Current.Name)' $($top.Current.ControlType.ProgrammaticName) rect=$($top.Current.BoundingRectangle)"
      function Down($element, $depth) {
        if ($depth -gt 3) { return }
        $child = $walker.GetFirstChild($element)
        while ($child) {
          try {
            $c = $child.Current
            $patterns = try { ($child.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName }) -join ',' } catch { "patterns failed: $($_.Exception.Message)" }
            "{0}{1} '{2}' id={3} class={4} enabled={5} rect={6} patterns={7}" -f ('  ' * $depth), $c.ControlType.ProgrammaticName, $c.Name, $c.AutomationId, $c.ClassName, $c.IsEnabled, $c.BoundingRectangle, $patterns
          } catch { "{0}element failed: {1}" -f ('  ' * $depth), $_.Exception.Message }
          Down $child ($depth + 1)
          $child = $walker.GetNextSibling($child)
        }
      }
      Down $top 1
    }
    $top = $walker.GetNextSibling($top)
  }
}
$owned = [System.Windows.Automation.PropertyCondition]::new($A::ProcessIdProperty, [int]$Process)
$window = $A::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Children, $owned)
"FindFirst window: $($window.Current.Name)"
$bar = $window.FindFirst([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.PropertyCondition]::new($A::ControlTypeProperty, [System.Windows.Automation.ControlType]::TitleBar))
"bar: $($bar.Current.Name) $($bar.Current.BoundingRectangle)"
$all = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
"descendants: $($all.Count)"
foreach ($e in $all) { try { "D $($e.Current.ControlType.ProgrammaticName) '$($e.Current.Name)' id=$($e.Current.AutomationId)" } catch { "D failed $($_.Exception.Message)" } }
