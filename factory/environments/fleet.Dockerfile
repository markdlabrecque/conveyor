# Fleet's toolchain and the real servers its tests start, from Fleet's dev/fleet.Dockerfile with its versions pinned.
# Debian's own packages and Drupal's other dependencies are what their repositories hold at build time.
FROM rust:1.100.1-trixie@sha256:df62ac7989cb1de3fe91497ed50fdb5148534baafcb75bdabef0a5f7b965f7a2
RUN rustup component add rustfmt clippy && cargo install --locked cargo-nextest@0.9.154 && rm -rf /usr/local/cargo/registry
RUN curl -fsSLo /usr/share/keyrings/sury.gpg https://packages.sury.org/php/apt.gpg \
 && echo "deb [signed-by=/usr/share/keyrings/sury.gpg] https://packages.sury.org/php/ trixie main" > /etc/apt/sources.list.d/sury.list \
 && apt-get update && apt-get install -y --no-install-recommends openssh-server openssh-client apache2 libapache2-mod-php8.4 \
    php8.4-cli php8.4-fpm php8.4-mysql php8.4-gd php8.4-xml php8.4-mbstring php8.4-curl php8.4-zip php8.4-sqlite3 php8.4-intl php8.3-cli php8.3-fpm \
    mariadb-server mariadb-client composer unzip procps \
 && rm -rf /var/lib/apt/lists/*
# wp-cli, and the WordPress and Drupal sites the tests copy from /opt/fixtures.
RUN update-alternatives --set php /usr/bin/php8.4 \
 && curl -fsSLo /usr/local/bin/wp https://github.com/wp-cli/wp-cli/releases/download/v3.0.1/wp-cli-3.0.1.phar \
 && echo "1483f4d6e463633adf961044b8dee3d231e74a5b44351cc37705ae42d48314262bd8f026218347211fab8b515d270f678d9665b97359de90c050403c70b6b66d  /usr/local/bin/wp" | sha512sum -c - \
 && chmod +x /usr/local/bin/wp \
 && mkdir -p /opt/fixtures && wp --allow-root core download --version=7.2 --path=/opt/fixtures/wordpress \
 && export COMPOSER_ALLOW_SUPERUSER=1 \
 && composer create-project --no-interaction drupal/recommended-project:11.5.1 /opt/fixtures/drupal \
 && cd /opt/fixtures/drupal \
 && composer require --no-interaction --update-with-all-dependencies drupal/core-recommended:11.5.1 \
    drupal/core-composer-scaffold:11.5.1 drupal/core-project-message:11.5.1 drush/drush:13.8.1 \
 && chmod -R a+rwX /opt/fixtures /usr/local/cargo /usr/local/rustup
# The test gate's settings, outside the tree so that a change cannot edit them. The path is inside target/nextest/default.
RUN mkdir /opt/conveyor \
 && printf '%s\n' '[profile.default]' 'fail-fast = false' 'retries = 0' '[profile.default.junit]' 'path = "junit.xml"' > /opt/conveyor/nextest.toml
# The recorded bench cases' commands read the settings by the path they had before the rename.
RUN ln -s conveyor /opt/foundry
# The tests start sshd as the run's user, 1000: it needs a name, and a password field that is not locked, or sshd
# refuses the login.
RUN useradd --create-home --uid 1000 --password "*" fleet
