#!/bin/bash

# ./tailwind -o public/styles.css --watch &
templ generate --watch --proxy="http://localhost:8080" --cmd="make dev"