<?php
// Existing files are served as they are, and everything else goes to index.php
register_shutdown_function(fn() => file_put_contents("php://stderr", "$_SERVER[REQUEST_METHOD] $_SERVER[REQUEST_URI] " . http_response_code() . "\n"));
if (is_file($_SERVER["DOCUMENT_ROOT"] . urldecode(parse_url($_SERVER["REQUEST_URI"], PHP_URL_PATH) ?: "/"))) return false;
$_SERVER["SCRIPT_NAME"] = $_SERVER["PHP_SELF"] = "/index.php";
$_SERVER["SCRIPT_FILENAME"] = $_SERVER["DOCUMENT_ROOT"] . "/index.php";
require $_SERVER["SCRIPT_FILENAME"];
