import ky from "ky";

export const kyInstance = ky.create({
  prefixUrl: import.meta.env.DEV ? 'http://localhost:8080' : '/',
})

