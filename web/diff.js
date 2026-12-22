/** Builds a readable diff. Uses textContent throughout: patches come from strangers. */
export function diffElement(patch) {
  const pre = document.createElement("pre");
  pre.className = "diff";
  pre.tabIndex = 0;
  // Lines left in the hunk. Outside hunks there are only file headers.
  let left = [0, 0];
  for (const line of patch.trimEnd().split(/\r?\n/)) {
    const inHunk = left[0] > 0 || left[1] > 0;
    if (!inHunk && /^(index |new file mode|deleted file mode|--- |\+\+\+ )/.test(line)) continue;
    const row = document.createElement("span");
    const file = !inHunk && /^diff --git a\/.+ b\/(.+)$/.exec(line);
    const hunk = !inHunk && /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) left = [Number(hunk[1] ?? 1), Number(hunk[2] ?? 1)];
    else if (inHunk) {
      if (!line.startsWith("+") && !line.startsWith("\\")) left[0]--;
      if (!line.startsWith("-") && !line.startsWith("\\")) left[1]--;
    }
    if (file) row.className = "file";
    else if (hunk) row.className = "hunk";
    else if (line.startsWith("+")) row.className = "add";
    else if (line.startsWith("-")) row.className = "del";
    row.textContent = file ? file[1] : line || " ";
    pre.append(row);
  }
  return pre;
}
