# Using your own image or language with serve()

`serve()` knows nothing about frameworks. It puts files into `/app`, sends a signal, and passes HTTP requests on. Any image works if a program in it (a *runner*) follows the rules below. The ones for [Python](../runners/uksnap_python.py), [Node.js](../runners/uksnap_node.sh) and [PHP](../runners/uksnap_php.sh) are good starting points.

## The rules

| Path | Purpose |
| --- | --- |
| `/app` | the files from the page. The runner must create this directory |
| `/run/uksnap/ctl` | named pipe. `serve()` writes one line when the files have changed. The line holds random hex digits that can be used as a seed |
| `/run/uksnap/reply` | named pipe. The runner answers with `ready` once the new version accepts requests, or `failed` |
| `/run/uksnap/log` | named pipe. Whatever is written here appears in the panel |
| `/run/uksnap/ready` | an ordinary file. The runner creates it when it is ready for the first line on `ctl` |

- The backend must listen on `127.0.0.1:8000`.
- Always answer on `reply`, even when the code is broken. The page waits for it.
- Open the pipes for reading and writing at the same time (`exec 3<>/run/uksnap/ctl` in a shell). Then nothing blocks while the page is not connected.
- Do slow work, such as loading a framework, before creating `ready`. It ends up in the `.snap`, and visitors never wait for it.

`setup.sh` only has to start the runner and wait:

```sh
set -e
ruby /opt/uksnap/run.rb &
until [ -e /run/uksnap/ready ]; do kill -0 $!; sleep 0.2; done
```

## Example: Ruby and Sinatra

`images/ruby/Dockerfile`:

```dockerfile
FROM ruby:3.4-alpine
RUN gem install --no-document sinatra rackup webrick
COPY images/ruby/run.rb /opt/uksnap/
```

`images/ruby/run.rb`:

```ruby
require "sinatra/base"
require "rackup"
require "webrick"
require "rackup/handler/webrick"
require "fileutils"

RUN = "/run/uksnap"
FileUtils.mkdir_p([RUN, "/app"])
%w[ctl reply log].each { |name| File.mkfifo("#{RUN}/#{name}") }
ctl = File.open("#{RUN}/ctl", "r+")
log = File.open("#{RUN}/log", "r+")
$stdout.reopen(log); $stderr.reopen(log)
$stdout.sync = true
Dir.chdir("/app")
FileUtils.touch("#{RUN}/ready")

def reply(text) = File.write("#{RUN}/reply", text)

pid = nil
while ctl.gets
  if pid
    Process.kill(:KILL, pid) rescue nil
    Process.wait(pid)
  end
  pid = fork do
    load "/app/app.rb"
    App.set :host_authorization, { permitted_hosts: [] }
    Rackup::Handler::WEBrick.run(App, Host: "127.0.0.1", Port: 8000, StartCallback: -> { reply("ready") })
  rescue Exception => e
    puts e.full_message(highlight: false)
    reply("failed")
    exit! 1
  end
end
```

On the page, pass an object as `runtime`:

```html
<script type="text/x-ruby" data-file="app.rb">
class App < Sinatra::Base
  get("/api/hello") { "Hello from Sinatra" }
end
</script>

<script type="module">
import { serve } from "https://uniras.github.io/uksnap/serve.js";
serve({
  runtime: { name: "Ruby", entry: "app.rb", start: "ruby /opt/uksnap/run.rb" },
  image: "images/ruby.erofs",
  snapshot: "images/ruby.snap",
  prefix: "/api/",
});
</script>
```

`start` is used only when there is no usable `.snap`. See [build.md](build.md) for how to build the image.

## Adding a framework to an existing runner

The runners load whatever they find, so another framework often needs only a longer install line in the Dockerfile. For Django, add `django djangorestframework` to `images/python/Dockerfile`, and use a `main.py` like this:

```python
import os
os.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings")
from django.core.wsgi import get_wsgi_application
app = get_wsgi_application()
```

Create the project from the command line in the panel (`django-admin startproject config .`), and apply. Run `python manage.py migrate` there too.
