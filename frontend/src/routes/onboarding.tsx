import { useState } from 'react';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { z } from 'zod';
import { useForm, SubmitHandler } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation } from '@tanstack/react-query';
import { signupRequest } from '../api/auth';
import { createWebsite } from '../api/websites';

export const Route = createFileRoute('/onboarding')({
  component: Onboarding,
});

type OnboardingStep = 'account' | 'website' | 'script' | 'verify';

function Onboarding() {
  const [currentStep, setCurrentStep] = useState<OnboardingStep>('account');
  const navigate = useNavigate();

  const steps = [
    { id: 'account', label: 'Create account' },
    { id: 'website', label: 'Add website' },
    { id: 'script', label: 'Add script' },
    { id: 'verify', label: 'Verify' },
  ];

  const handleNext = () => {
    const currentIndex = steps.findIndex(step => step.id === currentStep);
    if (currentIndex < steps.length - 1) {
      setCurrentStep(steps[currentIndex + 1].id as OnboardingStep);
    } else {
      navigate({ 
        to: '/',
        search: {
          from: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
          to: new Date().toISOString().split('T')[0],
          device: 'browsers',
          page: 'entry_pages',
          location: 'cities'
        }
      });
    }
  };

  return (
    <div className="min-h-screen flex flex-col items-center bg-background p-8">
      {/* Progress indicator */}
      <div className="w-full max-w-3xl mb-12">
        <div className="flex justify-between">
          {steps.map((step, index) => {
            const isActive = step.id === currentStep;
            const isPast = steps.findIndex(s => s.id === currentStep) > index;
            return (
              <div key={step.id} className="flex items-center flex-1">
                <div className="relative flex flex-col items-center flex-1">
                  <div
                    className={`w-3 h-3 rounded-full ${
                      isActive || isPast ? 'bg-button' : 'bg-tertiaryLight'
                    }`}
                  />
                  <span className="mt-2 text-sm text-textColor">{step.label}</span>
                  {index < steps.length - 1 && (
                    <div
                      className={`absolute top-[6px] w-full h-[2px] left-1/2 ${
                        isPast ? 'bg-button' : 'bg-tertiaryLight'
                      }`}
                    />
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Content area */}
      <div className="w-full max-w-xl">
        <h1 className="text-3xl font-bold text-textColor mb-8 text-center">
          {steps.find(step => step.id === currentStep)?.label}
        </h1>
        
        {/* Step content will be rendered here */}
        {currentStep === 'account' && (
          <CreateAccountStep onNext={handleNext} />
        )}
        {currentStep === 'website' && (
          <WebsiteStep onNext={handleNext} />
        )}
        {currentStep === 'script' && (
          <ScriptStep onNext={handleNext} />
        )}
        {currentStep === 'verify' && (
          <VerifyStep onNext={handleNext} />
        )}
      </div>
    </div>
  );
}

const signupSchema = z.object({
  email: z.string().email("Invalid email address"),
  password: z.string().min(6, "Password must be at least 6 characters"),
  confirmPassword: z.string().min(6, "Password must be at least 6 characters"),
}).refine((data) => data.password === data.confirmPassword, {
  message: "Passwords don't match",
  path: ["confirmPassword"],
});

type SignupInputs = z.infer<typeof signupSchema>;

function CreateAccountStep({ onNext }: { onNext: () => void }) {
  const { register, handleSubmit, formState: { errors } } = useForm<SignupInputs>({
    resolver: zodResolver(signupSchema),
  });

  const signupMutation = useMutation({
    mutationFn: signupRequest,
    onSuccess: () => {
      onNext();
    },
  });

  const onSubmit: SubmitHandler<SignupInputs> = (data) => {
    signupMutation.mutate(data);
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="rounded-xl flex flex-col gap-6 w-full bg-tertiaryLight p-10">
      <div className="flex flex-col">
        <label className="flex flex-col gap-2 text-textColor tp-semibold">
          Email
          <input
            {...register("email")}
            type="email"
            className="bg-background text-textColor rounded-md px-4 py-3 outline-none"
            placeholder="user@site.com"
          />
        </label>
        {errors.email && <span className="text-red text-sm mt-1">{errors.email.message}</span>}
      </div>

      <div className="flex flex-col">
        <label className="gap-2 flex flex-col text-textColor tp-semibold">
          Password
          <input
            {...register("password")}
            type="password"
            className="bg-background text-textColor rounded-md px-4 py-3 outline-none"
            placeholder="********"
          />
        </label>
        {errors.password && <span className="text-red text-sm mt-1">{errors.password.message}</span>}
      </div>

      <div className="flex flex-col">
        <label className="gap-2 flex flex-col text-textColor tp-semibold">
          Confirm Password
          <input
            {...register("confirmPassword")}
            type="password"
            className="bg-background text-textColor rounded-md px-4 py-3 outline-none"
            placeholder="********"
          />
        </label>
        {errors.confirmPassword && <span className="text-red text-sm mt-1">{errors.confirmPassword.message}</span>}
      </div>

      {signupMutation.isError && (
        <div className="text-red text-center">{signupMutation.error.message}</div>
      )}

      <button 
        type="submit" 
        disabled={signupMutation.isPending}
        className="bg-button text-textColor py-3 px-6 rounded-md disabled:opacity-50 mt-4"
      >
        {signupMutation.isPending ? 'Creating account...' : 'Next'}
      </button>
    </form>
  );
}

const websiteSchema = z.object({
  name: z.string().min(1, "Website name is required"),
  url: z.string().url("Please enter a valid URL"),
});

type WebsiteInputs = z.infer<typeof websiteSchema>;

function WebsiteStep({ onNext }: { onNext: () => void }) {
  const { register, handleSubmit, formState: { errors } } = useForm<WebsiteInputs>({
    resolver: zodResolver(websiteSchema),
  });

  const websiteMutation = useMutation({
    mutationFn: createWebsite,
    onSuccess: () => {
      onNext();
    },
  });

  const onSubmit: SubmitHandler<WebsiteInputs> = (data) => {
    websiteMutation.mutate(data);
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="rounded-xl flex flex-col gap-6 w-full bg-tertiaryLight p-10">
      <div className="flex flex-col">
        <label className="flex flex-col gap-2 text-textColor tp-semibold">
          Website Name
          <input
            {...register("name")}
            type="text"
            className="bg-background text-textColor rounded-md px-4 py-3 outline-none"
            placeholder="My Awesome Website"
          />
        </label>
        {errors.name && <span className="text-red text-sm mt-1">{errors.name.message}</span>}
      </div>

      <div className="flex flex-col">
        <label className="gap-2 flex flex-col text-textColor tp-semibold">
          Website URL
          <input
            {...register("url")}
            type="url"
            className="bg-background text-textColor rounded-md px-4 py-3 outline-none"
            placeholder="https://example.com"
          />
        </label>
        {errors.url && <span className="text-red text-sm mt-1">{errors.url.message}</span>}
      </div>

      {websiteMutation.isError && (
        <div className="text-red text-center">{websiteMutation.error.message}</div>
      )}

      <button 
        type="submit" 
        disabled={websiteMutation.isPending}
        className="bg-button text-textColor py-3 px-6 rounded-md disabled:opacity-50 mt-4"
      >
        {websiteMutation.isPending ? 'Adding website...' : 'Next'}
      </button>
    </form>
  );
}

function ScriptStep({ onNext }: { onNext: () => void }) {
  const [copied, setCopied] = useState(false);
  const scriptCode = `<script>
  (function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':
  new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],
  j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src=
  '/analytics.js'+dl;f.parentNode.insertBefore(j,f);
  })(window,document,'script','dataLayer','analytics');
</script>`;

  const handleCopy = () => {
    navigator.clipboard.writeText(scriptCode);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="rounded-xl flex flex-col gap-6 w-full bg-tertiaryLight p-10">
      <div className="flex flex-col gap-4">
        <h3 className="text-xl font-semibold text-textColor">Add this script to your website</h3>
        <p className="text-textColor opacity-80">
          Copy and paste this code snippet into the <code>&lt;head&gt;</code> section of your website.
        </p>
      </div>

      <div className="relative">
        <pre className="bg-background rounded-md p-4 overflow-x-auto">
          <code className="text-textColor whitespace-pre-wrap">{scriptCode}</code>
        </pre>
        <button
          onClick={handleCopy}
          className="absolute top-4 right-4 bg-button text-textColor py-2 px-4 rounded-md text-sm hover:opacity-90"
        >
          {copied ? 'Copied!' : 'Copy'}
        </button>
      </div>

      <div className="flex flex-col gap-4 mt-4">
        <h4 className="font-semibold text-textColor">Installation Instructions:</h4>
        <ol className="list-decimal list-inside space-y-2 text-textColor opacity-80">
          <li>Copy the code snippet above</li>
          <li>Open your website's HTML file or template</li>
          <li>Paste the code just before the closing <code>&lt;/head&gt;</code> tag</li>
          <li>Save the file and deploy your changes</li>
        </ol>
      </div>

      <button 
        onClick={onNext}
        className="bg-button text-textColor py-3 px-6 rounded-md mt-6"
      >
        Next
      </button>
    </div>
  );
}

function VerifyStep({ onNext }: { onNext: () => void }) {
  const [isVerifying, setIsVerifying] = useState(false);
  const [verificationStatus, setVerificationStatus] = useState<'pending' | 'success' | 'error'>('pending');

  const verifyInstallation = async () => {
    setIsVerifying(true);
    try {
      const response = await fetch('/api/verify-installation');
      if (response.ok) {
        setVerificationStatus('success');
        setTimeout(onNext, 2000); // Auto-proceed after success
      } else {
        setVerificationStatus('error');
      }
    } catch (error) {
      setVerificationStatus('error');
    } finally {
      setIsVerifying(false);
    }
  };

  return (
    <div className="rounded-xl flex flex-col gap-6 w-full bg-tertiaryLight p-10">
      <div className="flex flex-col gap-4 items-center text-center">
        <h3 className="text-xl font-semibold text-textColor">Verify Installation</h3>
        <p className="text-textColor opacity-80">
          Let's verify that the analytics script is properly installed on your website.
        </p>
      </div>

      <div className="flex flex-col items-center gap-4 py-6">
        {verificationStatus === 'pending' && (
          <>
            <div className="text-textColor mb-4">
              Click the button below once you've added the script to your website
            </div>
            <button
              onClick={verifyInstallation}
              disabled={isVerifying}
              className="bg-button text-textColor py-3 px-6 rounded-md disabled:opacity-50"
            >
              {isVerifying ? 'Verifying...' : 'Verify Installation'}
            </button>
          </>
        )}

        {verificationStatus === 'success' && (
          <div className="flex flex-col items-center gap-4">
            <div className="w-16 h-16 rounded-full bg-green flex items-center justify-center">
              <svg className="w-8 h-8 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
              </svg>
            </div>
            <p className="text-textColor font-semibold">Great! The script is installed correctly</p>
            <p className="text-textColor opacity-80">Redirecting to dashboard...</p>
          </div>
        )}

        {verificationStatus === 'error' && (
          <div className="flex flex-col items-center gap-4">
            <div className="w-16 h-16 rounded-full bg-red flex items-center justify-center">
              <svg className="w-8 h-8 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </div>
            <p className="text-textColor font-semibold">Installation not detected</p>
            <p className="text-textColor opacity-80">
              Please make sure you've added the script correctly and try again
            </p>
            <button
              onClick={() => setVerificationStatus('pending')}
              className="bg-button text-textColor py-2 px-4 rounded-md mt-2"
            >
              Try Again
            </button>
          </div>
        )}
      </div>

      {verificationStatus !== 'success' && (
        <div className="flex justify-center mt-4">
          <button
            onClick={onNext}
            className="text-textColor opacity-70 hover:opacity-100"
          >
            Skip verification for now
          </button>
        </div>
      )}
    </div>
  );
} 