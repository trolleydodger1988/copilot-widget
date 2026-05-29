<#
.SYNOPSIS
    PostToolUse hook: intercepts large terminal output saved to file and redirects
    the agent to use ripgrep instead of blindly reading the entire file.

.DESCRIPTION
    When run_in_terminal or get_terminal_output produces output large enough that
    VS Code writes it to a file, this hook injects additionalContext telling the
    agent to use ripgrep (rg) to search the file for relevant content, then read
    only the targeted lines.
#>

# Read stdin JSON
$rawInput = [Console]::In.ReadToEnd()
if (-not $rawInput) { exit 0 }

try {
    $input_data = $rawInput | ConvertFrom-Json -ErrorAction Stop
} catch {
    exit 0
}

# Only act on terminal-related tools
$terminalTools = @('run_in_terminal', 'get_terminal_output')
$toolName = $input_data.tool_name
if ($toolName -notin $terminalTools) { exit 0 }

# Check if the tool_response indicates output was written to a file
$response = [string]$input_data.tool_response
if (-not $response) { exit 0 }

# Match the VS Code pattern: "Large tool result (...) written to file...content at: <path>"
# Captures any file path after "content at:" (drive letter or UNC or unix path)
$pattern = 'content at:\s*([A-Za-z]:\\[^\s"]+|/[^\s"]+)'
$match = [regex]::Match($response, $pattern, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)

if (-not $match.Success) { exit 0 }

$filePath = $match.Groups[1].Value.Trim()

# Count lines in the output file
$lineCount = 0
if (Test-Path $filePath) {
    $lineCount = (Get-Content $filePath -Raw).Split("`n").Count
}

# Build the additionalContext message
$context = @"
TERMINAL OUTPUT STRATEGY (Hook-enforced):
The terminal output ($lineCount lines) was saved to: $filePath

DO NOT read this file from the beginning. Instead:
1. Use ripgrep (rg) to search the file for keywords relevant to your current task
   Example: rg "error|failed|warning" "$filePath"
2. Once you identify the relevant line number(s), use read_file with targeted startLine/endLine
3. If ripgrep finds nothing relevant, read the LAST 30-50 lines of the file (tail), as the most relevant output is usually at the end

This file has $lineCount lines. Reading it top-to-bottom wastes context and buries the signal in noise.
"@

# Return the hook output with additionalContext
$output = @{
    hookSpecificOutput = @{
        hookEventName     = 'PostToolUse'
        additionalContext = $context
    }
} | ConvertTo-Json -Depth 3 -Compress

Write-Output $output
exit 0
