import { zodResolver } from '@hookform/resolvers/zod'
import { useMutation } from '@tanstack/react-query'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { SubmitHandler, useForm } from 'react-hook-form'
import { z } from 'zod'

import { signupRequest } from '@/api/auth'

import { thirtyDaysAgoPretty, todayPretty } from '.'

export const Route = createFileRoute('/signup')({
  component: Signup,
})

const signupSchema = z
  .object({
    confirmPassword: z
      .string()
      .min(6, 'Password must be at least 6 characters'),
    email: z.string().email('Invalid email address'),
    password: z.string().min(6, 'Password must be at least 6 characters'),
  })
  .refine((data) => data.password === data.confirmPassword, {
    message: "Passwords don't match",
    path: ['confirmPassword'],
  })

type SignupInputs = z.infer<typeof signupSchema>

function Signup() {
  const {
    formState: { errors },
    handleSubmit,
    register,
  } = useForm<SignupInputs>({
    resolver: zodResolver(signupSchema),
  })
  const navigate = useNavigate()

  const signupMutation = useMutation({
    mutationFn: signupRequest,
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

  const onSubmit: SubmitHandler<SignupInputs> = (data) => {
    signupMutation.mutate(data)
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-background">
      <div className="flex gap-6 flex-col justify-center items-center w-full">
        <h1 className="text-textColor tp-header text-center">Sign up</h1>
        <form
          className="rounded-xl max-w-[460px] flex flex-col gap-10 w-full bg-tertiaryLight p-10"
          onSubmit={handleSubmit(onSubmit)}
        >
          <div className="flex flex-col">
            <label className="flex flex-col gap-2 text-textColor tp-semibold">
              Email
              <input
                {...register('email')}
                className="bg-background text-textColor rounded-md px-4 py-3 outline-none"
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
          <div className="flex flex-col">
            <label className="gap-2 flex flex-col text-textColor tp-semibold">
              Password
              <input
                {...register('password')}
                className="bg-background text-textColor rounded-md px-4 py-3 outline-none"
                id="password"
                placeholder="********"
                type="password"
              />
            </label>
            {errors.password && (
              <span className="text-red text-sm mt-1">
                {errors.password.message}
              </span>
            )}
          </div>
          <div className="flex flex-col">
            <label className="gap-2 flex flex-col text-textColor tp-semibold">
              Confirm Password
              <input
                {...register('confirmPassword')}
                className="bg-background text-textColor rounded-md px-4 py-3 outline-none"
                id="confirmPassword"
                placeholder="********"
                type="password"
              />
            </label>
            {errors.confirmPassword && (
              <span className="text-red text-sm mt-1">
                {errors.confirmPassword.message}
              </span>
            )}
          </div>
          {signupMutation.isError && (
            <div className="text-red text-center -mb-[10px]">
              {signupMutation.error.message}
            </div>
          )}
          <button
            className="bg-button text-textColor py-[14px] px-[24px] rounded-md disabled:opacity-50"
            disabled={signupMutation.isPending}
            type="submit"
          >
            {signupMutation.isPending ? 'Signing up...' : 'Sign up'}
          </button>
        </form>
      </div>
    </div>
  )
}
