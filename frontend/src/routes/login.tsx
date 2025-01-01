import { zodResolver } from '@hookform/resolvers/zod'
import { useMutation } from '@tanstack/react-query'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { useForm } from 'react-hook-form'
import { z } from 'zod'

import { loginRequest } from '@/api/auth'
import Input from '@/components/base/Input'
import { PasswordInput } from '@/components/base/PasswordInput'

import { thirtyDaysAgoPretty, todayPretty } from '.'

export const Route = createFileRoute('/login')({
  component: Login,
})

const loginSchema = z.object({
  email: z.string().email('Invalid email address'),
  password: z.string().min(6, 'Password must be at least 6 characters'),
})

type LoginInputs = z.infer<typeof loginSchema>

function Login() {
  const {
    formState: { errors },
    handleSubmit,
    register,
  } = useForm<LoginInputs>({
    resolver: zodResolver(loginSchema),
  })
  const navigate = useNavigate()

  const loginMutation = useMutation({
    mutationFn: loginRequest,
    onSuccess: () => {
      navigate({
        search: {
          device: 'browsers',
          from: thirtyDaysAgoPretty,
          location: 'cities',
          page: 'entry_pages',
          to: todayPretty,
        },
        to: '/',
      })
    },
  })

  const onSubmit = (data: LoginInputs) => {
    loginMutation.mutate(data)
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-background">
      <div className="flex gap-6 flex-col justify-center items-center w-full">
        <h1 className="text-textColor tp-header text-center">Log in</h1>
        <form
          className="rounded-xl max-w-[460px] flex flex-col gap-10 w-full bg-tertiaryLight p-10"
          onSubmit={handleSubmit(onSubmit)}
        >
          <div className="flex flex-col">
            <label className="flex flex-col gap-2 text-textColor tp-semibold">
              Email
              <Input
                {...register('email')}
                id="email"
                placeholder="user@site.com"
                type="email"
              />
            </label>
            {errors.email && (
              <span className="text-red text-sm mt-1">
                {errors.email.message}
              </span>
            )}
          </div>
          <PasswordInput
            error={errors.password?.message}
            label="Password"
            {...register('password')}
            id="password"
            placeholder="********"
          />
          {loginMutation.isError && (
            <div className="text-red text-center -mb-[10px]">
              {loginMutation.error.message}
            </div>
          )}
          <button
            className="bg-button text-textColor py-[14px] px-[24px] rounded-md disabled:opacity-50"
            disabled={loginMutation.isPending}
            type="submit"
          >
            {loginMutation.isPending ? 'Logging in...' : 'Log in'}
          </button>
        </form>
      </div>
    </div>
  )
}
