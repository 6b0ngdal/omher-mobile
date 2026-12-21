#!/bin/sh
# No pinned official bootstrap and no accepted live platform. Do not fetch
# a script, search PATH for an installer or trust an environment override.
printf '%s\n' 'Bongdal Pocket: official bundle unverified. Setup stopped. Nothing was installed.' >&2
exit 1
