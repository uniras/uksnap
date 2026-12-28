<?php
// Reports syntax errors in /app, all in one process because starting PHP for each file is slow
$ok = true;
$files = new RecursiveIteratorIterator(new RecursiveCallbackFilterIterator(
    new RecursiveDirectoryIterator("/app", FilesystemIterator::SKIP_DOTS),
    fn($f) => $f->isDir() ? $f->getFilename() !== "vendor" : $f->getExtension() === "php"));
foreach ($files as $file) {
    try { token_get_all(file_get_contents($file), TOKEN_PARSE); }
    catch (ParseError $e) { echo "Parse error: {$e->getMessage()} in $file on line {$e->getLine()}\n"; $ok = false; }
}
if (!is_file("/app/index.php")) { echo "There is no index.php\n"; $ok = false; }
exit($ok ? 0 : 1);
