# A Drupal site's copy: PHP 8.4 with php-fpm, nginx on port 8080, Composer and a drush wrapper. MariaDB runs as a service.
# Built with no context files, so every config file is written here. The run's container is user 1000 with every
# capability dropped, so nginx and php-fpm keep their pid files, logs and temp files in /tmp.
FROM php:8.4-fpm-bookworm
RUN apt-get update \
 && apt-get install -y --no-install-recommends nginx mariadb-client git unzip curl ca-certificates \
    libpng-dev libjpeg62-turbo-dev libfreetype6-dev libwebp-dev libzip-dev libicu-dev \
 && docker-php-ext-configure gd --with-freetype --with-jpeg --with-webp \
 && docker-php-ext-install -j"$(nproc)" pdo_mysql gd zip intl opcache \
 && rm -rf /var/lib/apt/lists/*
COPY --from=composer:2 /usr/bin/composer /usr/local/bin/composer
# Mail is dropped by PHP too: nothing a page sends leaves the run.
RUN printf '%s\n' 'sendmail_path = /bin/true' 'memory_limit = 512M' 'upload_max_filesize = 64M' 'post_max_size = 64M' > /usr/local/etc/php/conf.d/conveyor.ini
# Read after the image's own zz-docker.conf, so these settings win.
RUN printf '%s\n' '[global]' 'pid = /tmp/php-fpm.pid' 'error_log = /tmp/php-fpm.log' '[www]' 'access.log = /dev/null' > /usr/local/etc/php-fpm.d/zzz-conveyor.conf \
 && sed -i -e 's/^user = /;user = /' -e 's/^group = /;group = /' /usr/local/etc/php-fpm.d/www.conf
RUN cat > /etc/nginx/conveyor.conf.template <<'CONF'
pid /tmp/conveyor-nginx.pid;
error_log /tmp/conveyor-nginx.log;
events {}
http {
  include /etc/nginx/mime.types;
  access_log off;
  client_body_temp_path /tmp/nginx-body;
  proxy_temp_path /tmp/nginx-proxy;
  fastcgi_temp_path /tmp/nginx-fastcgi;
  uwsgi_temp_path /tmp/nginx-uwsgi;
  scgi_temp_path /tmp/nginx-scgi;
  client_max_body_size 64m;
  server {
    listen 8080;
    root @ROOT@;
    index index.php index.html;
    location / { try_files $uri /index.php?$query_string; }
    location ~ ^/sites/[^/]+/files/styles/ { try_files $uri /index.php?$query_string; }
    location ~ \.php$|^/update.php {
      fastcgi_split_path_info ^(.+?\.php)(|/.*)$;
      try_files $fastcgi_script_name =404;
      include /etc/nginx/fastcgi_params;
      fastcgi_param HTTP_HOST $http_host;
      fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
      fastcgi_param PATH_INFO $fastcgi_path_info;
      fastcgi_pass 127.0.0.1:9000;
    }
  }
}
CONF
RUN cat > /usr/local/bin/conveyor-serve <<'SH' && chmod 755 /usr/local/bin/conveyor-serve
#!/bin/sh
# Serves SITE_ROOT on port 8080, in the background.
set -e
sed "s|@ROOT@|${SITE_ROOT:?SITE_ROOT is not set}|" /etc/nginx/conveyor.conf.template > /tmp/conveyor-nginx.conf
php-fpm -D
nginx -e /tmp/conveyor-nginx.log -c /tmp/conveyor-nginx.conf
SH
RUN cat > /usr/local/bin/drush <<'SH' && chmod 755 /usr/local/bin/drush
#!/bin/sh
# Runs the site's own drush: the nearest vendor/bin/drush at or above the current folder.
dir=$(pwd)
while :; do
  [ -x "$dir/vendor/bin/drush" ] && exec "$dir/vendor/bin/drush" "$@"
  [ "$dir" = / ] && { echo "drush: no vendor/bin/drush above $(pwd); run composer install" >&2; exit 127; }
  dir=$(dirname "$dir")
done
SH
